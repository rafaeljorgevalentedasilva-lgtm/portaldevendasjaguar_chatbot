export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json; charset=utf-8"
    };

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (request.method !== "POST") return json({ error: "Método não permitido." }, 405, cors);

    try {
      const body = await request.json();
      const query = String(body.query || "").trim().slice(0, 500);
      if (!query) return json({ error: "Digite o que está procurando." }, 400, cors);
      if (!env.AI) return json({ error: "O modelo de IA não está configurado no Worker." }, 500, cors);
      if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
        return json({ error: "As variáveis do Supabase não foram configuradas." }, 500, cors);
      }

      // A IA interpreta a intenção e sugere termos/categorias relacionadas.
      // Ela NÃO cria estabelecimentos: os resultados finais vêm exclusivamente do Supabase.
      const interpretation = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
        messages: [
          {
            role: "system",
            content: `Você é um interpretador de buscas de um catálogo de estabelecimentos locais.
Analise a necessidade do usuário e retorne SOMENTE JSON válido neste formato:
{"intent":"resumo curto da necessidade","terms":["termo 1","termo 2"],"categories":["categoria provável 1","categoria provável 2"]}
Regras:
- Entenda contexto, intenção, sinônimos e linguagem informal em português brasileiro.
- Exemplo: "quero comer", "comidas", "estou com fome" podem estar relacionados a lanchonete, restaurante, pizzaria, padaria e serviços de alimentação.
- Não invente nomes de lojas, produtos, preços ou serviços.
- terms deve conter até 12 termos curtos de busca que possam aparecer em nome, categoria, descrição, produtos ou serviços.
- categories deve conter até 8 tipos de estabelecimentos que realmente atendam à necessidade.
- Se a pergunta for específica, não amplie para categorias sem relação.
- Se não houver intenção comercial clara, retorne termos e categorias vazios.`
          },
          { role: "user", content: query }
        ],
        temperature: 0.1,
        max_tokens: 350
      });

      const raw = extractModelText(interpretation);
      const intent = parseIntent(raw);
      if (!intent.terms.length && !intent.categories.length) {
        return json({ intent: intent.intent || "", results: [], message: "Não consegui identificar uma busca comercial clara." }, 200, cors);
      }

      const catalog = await fetchCatalog(env);
      const ranked = rankCatalog(catalog, intent, body.userPosition)
        .slice(0, 5)
        .map(x => ({ ...x.store, _matched_terms: x.matches, _distance: x.distance }));

      return json({ intent: intent.intent, results: ranked }, 200, cors);
    } catch (err) {
      return json({ error: err?.message || "Erro interno ao consultar o catálogo." }, 500, cors);
    }
  }
};

function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers });
}

function extractModelText(result) {
  if (typeof result === "string") return result;
  return result?.response || result?.result || result?.text || JSON.stringify(result);
}

function parseIntent(raw) {
  const text = String(raw || "").replace(/```json|```/gi, "").trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return { intent: "", terms: [], categories: [] };
  try {
    const obj = JSON.parse(match[0]);
    return {
      intent: String(obj.intent || "").slice(0, 180),
      terms: cleanArray(obj.terms, 12),
      categories: cleanArray(obj.categories, 8)
    };
  } catch {
    return { intent: "", terms: [], categories: [] };
  }
}

function cleanArray(value, max) {
  return Array.isArray(value)
    ? value.map(x => String(x || "").trim()).filter(Boolean).slice(0, max)
    : [];
}

async function fetchCatalog(env) {
  const all = [];
  const pageSize = 500;
  for (let from = 0; from < 5000; from += pageSize) {
    const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/catalogo_publico_paginado`, {
      method: "POST",
      headers: {
        "apikey": env.SUPABASE_ANON_KEY,
        "Authorization": `Bearer ${env.SUPABASE_ANON_KEY}`,
        "Content-Type": "application/json",
        "Range-Unit": "items",
        "Range": `${from}-${from + pageSize - 1}`
      },
      body: JSON.stringify({ p_busca: null, p_categoria: null, p_plano: null })
    });
    if (!response.ok) throw new Error(`Supabase respondeu com status ${response.status}.`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error("O catálogo retornou um formato inesperado.");
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return all;
}

function norm(value) {
  return String(value ?? "")
    .toLocaleLowerCase("pt-BR")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ").trim();
}

function toList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(toList);
  if (typeof value === "object") return Object.values(value).flatMap(toList);
  return String(value).split(/[,;\n]+/).map(x => x.trim()).filter(Boolean);
}

function distanceKm(a, b) {
  const rad = x => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat/2)**2 + Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLon/2)**2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1-h));
}

function rankCatalog(catalog, intent, userPosition) {
  const terms = [...intent.terms, ...intent.categories].map(norm).filter(Boolean);
  const queryTokens = [...new Set(terms.flatMap(t => t.split(" ")).filter(t => t.length > 2))];
  const candidates = [];

  for (const store of catalog) {
    const products = toList(store.produtos_servicos);
    const fields = [
      store.nome, store.categoria, store.descricao,
      ...products
    ].map(norm).filter(Boolean);

    let score = 0;
    const matches = new Set();
    for (const term of terms) {
      const termTokens = term.split(" ").filter(t => t.length > 2);
      let termHit = false;
      for (const field of fields) {
        if (field === term || field.includes(term)) {
          score += 4;
          termHit = true;
          break;
        }
        const overlap = termTokens.filter(t => field.includes(t)).length;
        if (overlap) {
          score += overlap * 1.5;
          termHit = true;
        }
      }
      if (termHit) matches.add(term);
    }
    // Partial matching also helps when the AI returns a broader concept.
    for (const token of queryTokens) {
      if (fields.some(f => f.includes(token))) {
        score += 0.5;
        matches.add(token);
      }
    }
    if (score <= 0) continue;

    let distance = null;
    const lat = Number(store.latitude ?? store.lat ?? store.latitude_loja);
    const lon = Number(store.longitude ?? store.lon ?? store.longitude_loja);
    if (userPosition && Number.isFinite(lat) && Number.isFinite(lon)) {
      distance = distanceKm(userPosition, { lat, lon });
    }

    const rating = Number(store.media || 0);
    const total = Number(store.total || 0);
    const relevance = Math.min(1, score / 14);
    const ratingScore = total > 0 ? Math.max(0, Math.min(1, rating / 5)) : 0.5;
    const distanceScore = distance !== null ? Math.max(0, 1 - distance / 20) : 0.5;
    const rank = relevance * 0.68 + ratingScore * 0.22 + distanceScore * 0.10;

    candidates.push({ store, score, rank, matches: [...matches].slice(0, 5), distance });
  }

  return candidates.sort((a, b) =>
    b.rank - a.rank ||
    Number(b.store.media || 0) - Number(a.store.media || 0) ||
    String(a.store.nome || "").localeCompare(String(b.store.nome || ""), "pt-BR")
  );
}
