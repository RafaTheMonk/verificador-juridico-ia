/**
 * Cliente do DJEN (Diário de Justiça Eletrônico Nacional, CNJ).
 *
 * API pública de comunicações processuais, sem chave:
 *   https://comunicaapi.pje.jus.br/api/v1/comunicacao
 *
 * Usado em dois pontos:
 *   - processo CNJ: busca por numeroProcesso quando o Datajud falha ou não acha;
 *   - recurso do STJ (REsp, AREsp, HC...): busca textual pelo número, já que o
 *     SCON fica atrás do desafio do Cloudflare. O cabeçalho de cada publicação
 *     do STJ traz classe, número, UF e registro: "REsp 2216763/AL (2025/0190257-2)".
 *
 * Limite: o STJ só publica no DJEN desde dezembro de 2024. Recurso sem
 * publicação a partir daí não aparece, o que NÃO prova que ele não existe.
 */

import { httpRequest } from "../utils/httpClient.js";

const BASE = "https://comunicaapi.pje.jus.br/api/v1/comunicacao";

/** Primeira data com publicações do STJ no DJEN (conferido em 01/12/2026). */
export const DJEN_STJ_DESDE = "2024-12";

const OPCOES_HTTP = { timeoutMs: 10000, maxRetries: 2 };

/** HTML da publicação vira texto corrido. */
export function textoPlano(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizarItem(item) {
  return {
    data: item.data_disponibilizacao || null,
    tribunal: item.siglaTribunal || null,
    tipoComunicacao: item.tipoComunicacao || null,
    tipoDocumento: item.tipoDocumento || null,
    classe: item.nomeClasse || null,
    orgao: item.nomeOrgao || null,
    numeroProcesso: item.numeroprocessocommascara || item.numero_processo || null,
    link: item.link || null,
    texto: textoPlano(item.texto),
  };
}

async function consultar(params) {
  const url = `${BASE}?${new URLSearchParams({ itensPorPagina: "100", ...params })}`;
  const res = await httpRequest(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    ...OPCOES_HTTP,
  });
  if (!res.ok) return { ok: false, url, erro: `HTTP ${res.status}`, itens: [] };
  const itens = (res.json?.items || []).map(normalizarItem);
  return { ok: true, url, itens };
}

/**
 * Publicações de um processo pelo número CNJ (com ou sem máscara).
 * Mais recentes primeiro.
 */
export async function buscarPorProcesso(numeroCnj) {
  const digitos = String(numeroCnj).replace(/\D/g, "");
  const r = await consultar({ numeroProcesso: digitos });
  return { ...r, encontrado: r.itens.length > 0 };
}

function escaparRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Lê o cabeçalho de uma publicação do STJ.
 * Aceita recurso envolvente: "AgInt no AREsp 3330202/SP (2026/0308298-3)".
 * @returns {{ envolvente, sigla, numero, uf, registro } | null}
 */
export function lerCabecalhoStj(texto, sigla, numero) {
  const inicio = String(texto || "").slice(0, 120); // o cabeçalho abre a publicação; citação no corpo vem depois
  const rx = new RegExp(
    `(?:^|\\s)((?:(?:AgInt|AgRg|EDcl|EREsp)\\s+(?:no|nos|na|nas|em)\\s+)*)` +
      `(${escaparRegex(sigla)})\\s+${escaparRegex(numero)}\\s*\\/\\s*([A-Z]{2})\\s*\\((\\d{4}\\/\\d{7}-\\d)\\)`,
    "i"
  );
  const m = inicio.match(rx);
  if (!m) return null;
  return {
    envolvente: m[1].trim() || null, // "AgInt no", "EDcl nos"... ou null quando é o próprio recurso
    sigla: m[2],
    numero,
    uf: m[3].toUpperCase(),
    registro: m[4],
  };
}

/**
 * Publicações do STJ sobre um recurso (ex.: REsp 2216763).
 * A busca textual devolve também decisões que só citam o número; ficam só as
 * publicações cujo cabeçalho é do próprio recurso.
 */
export async function buscarRecursoStj({ sigla, numero }) {
  const r = await consultar({ siglaTribunal: "STJ", texto: String(numero) });
  if (!r.ok) return { ...r, encontrado: false };

  const itens = [];
  let cabecalho = null;
  for (const item of r.itens) {
    const c = lerCabecalhoStj(item.texto, sigla, numero);
    if (!c) continue;
    itens.push({ ...item, cabecalho: c });
    cabecalho ??= c;
  }

  return { ok: true, url: r.url, encontrado: itens.length > 0, itens, cabecalho };
}
