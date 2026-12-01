/**
 * Adequação contextual via Gemini — DUAS PASSAGENS sequenciais.
 * Sem dependências externas — usa fetch nativo para a REST API do Gemini.
 *
 * Passagem 1: infere a tese da petição SEM ver o julgado (evita anchoring).
 * Passagem 2: compara a tese com os metadados reais e emite o veredito.
 */

// Aliases que o Google mantém apontando para os modelos atuais. Versão fixa
// (como a gemini-2.5-pro usada antes) sai do ar para projetos novos e quebra a
// camada. GEMINI_MODEL aceita uma lista separada por vírgula: o primeiro é o
// preferido e os outros entram quando ele responde sobrecarga ou indisponível.
// O Flash-Lite vem primeiro: a tarefa é classificar em poucas categorias, ele
// responde em 1 a 2 s, e o Flash (que raciocina antes) passou de 15 s ou deu
// 503 nos testes de 01/12/2026.
const MODELS = (process.env.GEMINI_MODEL || "gemini-flash-lite-latest,gemini-flash-latest")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
const GEMINI_URL = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

// Respostas que justificam tentar o próximo modelo da lista.
const TENTAR_PROXIMO = new Set([404, 429, 500, 503]);

// Tempo máximo de cada chamada. Sem isso, uma chamada presa segura a função
// até o maxDuration da Vercel e o fallback para regras nunca acontece.
// Timeout não passa para o próximo modelo: cai direto nas regras.
const TIMEOUT_MS = parseInt(process.env.GEMINI_TIMEOUT_MS || "15000", 10);

async function generate(apiKey, systemText, userText, expectJson = false) {
  const body = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: userText }] }],
    systemInstruction: { parts: [{ text: systemText }] },
    generationConfig: {
      temperature: 0,
      ...(expectJson ? { responseMimeType: "application/json" } : {}),
    },
  });

  for (const [i, model] of MODELS.entries()) {
    // A chave vai no cabeçalho, nunca na URL: URL com query aparece em log e
    // em mensagem de erro.
    const res = await fetch(GEMINI_URL(model), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.ok) {
      const data = await res.json();
      return { text: data.candidates?.[0]?.content?.parts?.[0]?.text ?? "", model };
    }

    const err = await res.json().catch(() => ({}));
    if (TENTAR_PROXIMO.has(res.status) && i < MODELS.length - 1) continue;
    throw new Error(`Gemini HTTP ${res.status} (${model}): ${err?.error?.message || "sem detalhe"}`);
  }
  throw new Error("Gemini: nenhum modelo configurado");
}

function parseJsonTolerante(s) {
  if (!s) return null;
  const start = Math.min(
    ...["{", "["].map((c) => (s.indexOf(c) === -1 ? Infinity : s.indexOf(c)))
  );
  if (!Number.isFinite(start)) return null;
  try { return JSON.parse(s.slice(start).replace(/```[\s\S]*$/, "").trim()); }
  catch { return null; }
}

export async function avaliarAdequacaoLLM({ referenciaNormalizada, contexto, conteudo }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  // ----------- Passagem 1: inferir tese sem mostrar o julgado ----------------
  const sys1 = `Você é um assistente jurídico experiente. Dado um trecho de petição
em que uma referência jurídica é citada, sua tarefa é inferir QUAL tese de mérito
aquela citação está sendo usada para sustentar — SEM saber ainda o que a decisão
citada de fato diz. Responda em JSON com duas chaves:
  "tese_inferida": string curta (até 25 palavras) descrevendo a tese
  "tribunal_esperado": uma das strings [STJ, STF, TJ estadual, TRF, TST, outro]`;

  const user1 = `Referência citada: ${referenciaNormalizada}\n\nTrecho da petição:\n"""\n${contexto}\n"""`;

  const r1 = await generate(apiKey, sys1, user1, true);
  const passo1 = parseJsonTolerante(r1.text) || { tese_inferida: "", tribunal_esperado: null };

  // Sem dados do julgado (fonte bloqueada ou fora do ar) não há o que comparar.
  // Pedir veredito ao modelo nesse caso é deixá-lo inventar, que é justamente o
  // erro que este serviço existe para pegar. Fica só a tese da passagem 1.
  if (!conteudo) {
    return {
      tese_inferida_na_peticao: passo1.tese_inferida || "",
      tribunal_esperado: passo1.tribunal_esperado || null,
      adequacao_tematica: "INDETERMINADO",
      adequacao_dispositivo: "INDETERMINADO",
      peso_precedencial: "NULO",
      justificativa: "Julgado não localizado nas fontes consultadas; adequação não avaliada.",
      metodo: `llm-gemini-tese (${r1.model})`,
    };
  }

  // ----------- Passagem 2: comparar com o julgado real -----------------------
  const sys2 = `Você recebe (a) a tese que uma petição quer sustentar e (b) os
metadados reais do julgado citado. Sua tarefa é avaliar três dimensões
INDEPENDENTES e retornar APENAS JSON:
{
  "adequacao_tematica": "ADEQUADO" | "PARCIAL" | "INADEQUADO",
  "adequacao_dispositivo": "UTIL" | "INUTIL" | "REVISAR_CONTRA_TESE",
  "peso_precedencial": "ALTO" | "MEDIO" | "BAIXO" | "NULO",
  "justificativa": "1-3 frases objetivas"
}
Regras:
- Se o dispositivo é NAO_CONHECIDO ou EXTINTO_SEM_MERITO → adequacao_dispositivo = INUTIL e peso_precedencial = NULO.
- Se o grau é "primeiro" → peso_precedencial = NULO.
- Se os assuntos nada têm a ver com a tese → adequacao_tematica = INADEQUADO.`;

  const user2 = `Tese que a petição quer sustentar:\n${passo1.tese_inferida || "(não inferida)"}

Metadados REAIS do julgado citado (${referenciaNormalizada}):
- tribunal: ${conteudo?.tribunal || "?"}
- grau: ${conteudo?.grau || "?"}
- assuntos: ${(conteudo?.assuntos || []).join("; ") || "(desconhecido)"}
- dispositivo: ${conteudo?.dispositivo || "(desconhecido)"}
- flags detectadas: ${(conteudo?.flags || []).join(", ") || "(nenhuma)"}
- ementa (trecho): ${(conteudo?.ementa || "").slice(0, 800) || "(indisponível)"}

Avalie as três dimensões em JSON.`;

  const r2 = await generate(apiKey, sys2, user2, true);
  const passo2 = parseJsonTolerante(r2.text) || {};

  return {
    tese_inferida_na_peticao: passo1.tese_inferida || "",
    tribunal_esperado: passo1.tribunal_esperado || null,
    adequacao_tematica: passo2.adequacao_tematica || "INDETERMINADO",
    adequacao_dispositivo: passo2.adequacao_dispositivo || "INDETERMINADO",
    peso_precedencial: passo2.peso_precedencial || "BAIXO",
    justificativa: passo2.justificativa || "",
    metodo: `llm-gemini-2pass (${[...new Set([r1.model, r2.model])].join(" + ")})`,
  };
}
