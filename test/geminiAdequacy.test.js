/**
 * Camada 3 via Gemini, sem rede: o fetch global é trocado por um falso que
 * registra as chamadas e devolve respostas prontas.
 */

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

import { avaliarAdequacaoLLM } from "../src/adequacy/geminiAdequacy.js";

const fetchOriginal = globalThis.fetch;
const chaveOriginal = process.env.GEMINI_API_KEY;

afterEach(() => {
  globalThis.fetch = fetchOriginal;
  if (chaveOriginal === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = chaveOriginal;
});

function respostaGemini(obj) {
  return new Response(
    JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function fetchFalso(respostas) {
  const chamadas = [];
  globalThis.fetch = async (url, init) => {
    chamadas.push({ url: String(url), headers: init.headers });
    const proxima = respostas.shift();
    return typeof proxima === "function" ? proxima() : proxima;
  };
  return chamadas;
}

const entrada = {
  referenciaNormalizada: "REsp 1810170",
  contexto: "A cobrança de taxa de conveniência é abusiva ao consumidor.",
};

test("sem dados do julgado, só infere a tese e não dá veredito", async () => {
  process.env.GEMINI_API_KEY = "chave-de-teste";
  const chamadas = fetchFalso([
    respostaGemini({ tese_inferida: "Abusividade da taxa de conveniência", tribunal_esperado: "STJ" }),
  ]);

  const r = await avaliarAdequacaoLLM({ ...entrada, conteudo: null });

  assert.equal(chamadas.length, 1, "a passagem 2 não pode rodar sem o julgado");
  assert.equal(r.tese_inferida_na_peticao, "Abusividade da taxa de conveniência");
  assert.equal(r.adequacao_tematica, "INDETERMINADO");
  assert.equal(r.adequacao_dispositivo, "INDETERMINADO");
  assert.match(r.metodo, /^llm-gemini-tese/);
});

test("a chave vai no cabeçalho, nunca na URL", async () => {
  process.env.GEMINI_API_KEY = "chave-de-teste";
  const chamadas = fetchFalso([respostaGemini({ tese_inferida: "x" })]);

  await avaliarAdequacaoLLM({ ...entrada, conteudo: null });

  assert.ok(!chamadas[0].url.includes("chave-de-teste"));
  assert.equal(chamadas[0].headers["x-goog-api-key"], "chave-de-teste");
});

test("modelo sobrecarregado (503) passa para o próximo da lista", async () => {
  process.env.GEMINI_API_KEY = "chave-de-teste";
  const chamadas = fetchFalso([
    new Response(JSON.stringify({ error: { message: "high demand" } }), { status: 503 }),
    respostaGemini({ tese_inferida: "Abusividade da taxa de conveniência" }),
    respostaGemini({
      adequacao_tematica: "INADEQUADO",
      adequacao_dispositivo: "INUTIL",
      peso_precedencial: "NULO",
      justificativa: "Trata de previdência privada.",
    }),
  ]);

  const r = await avaliarAdequacaoLLM({
    ...entrada,
    conteudo: { tribunal: "STJ", grau: "superior", assuntos: ["Previdência privada"], dispositivo: "NAO_CONHECIDO" },
  });

  assert.equal(chamadas.length, 3);
  assert.notEqual(chamadas[0].url, chamadas[1].url, "a segunda tentativa usa outro modelo");
  assert.equal(r.adequacao_tematica, "INADEQUADO");
  assert.equal(r.adequacao_dispositivo, "INUTIL");
});

test("erro que não é de sobrecarga não troca de modelo", async () => {
  process.env.GEMINI_API_KEY = "chave-de-teste";
  const chamadas = fetchFalso([
    new Response(JSON.stringify({ error: { message: "API key not valid" } }), { status: 400 }),
  ]);

  await assert.rejects(avaliarAdequacaoLLM({ ...entrada, conteudo: null }), /HTTP 400/);
  assert.equal(chamadas.length, 1);
});
