// Mercado y anticipados para el tablero.
//
// Mercado: quien gana los contratos de TI, en que entidades, por cuanto y
// contra cuantos oferentes (SECOP II Procesos, p6dx-8zbt, adjudicados).
// Anticipados: oportunidades antes del pliego --- contratos de TI que vencen
// (SECOP II Contratos, jbjy-vk9h) y lineas del plan anual de adquisiciones
// (SECOP II PAA Detalle, 9sue-ezhx).
//
// Son datos que cambian lento: se consultan una vez al dia y las demas
// corridas reutilizan data/mercado.json. El resultado se copia en
// data/latest.json (llave "mercado") para que la rutina lo lleve al tablero.
// No usa IA: cero tokens.

import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import path from "node:path";

const raiz = new URL("../", import.meta.url).pathname;
const CFG = JSON.parse(readFileSync(path.join(raiz, "config/parametros.json"), "utf8"));
const P = {
  valor_min: 100000000,
  dias_adjudicaciones: 365,
  meses_vencen: 6,
  horas_cache: 20,
  familias: ["V1.8111", "V1.4323"],
  ...(CFG.mercado || {}),
};
const DS = "https://www.datos.gov.co/resource";
const salida = path.join(raiz, "data/mercado.json");
const datosPath = path.join(raiz, "data/latest.json");
const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" });

// --- Reglas del portafolio (las mismas del radar) ---------------------------
const norm = (s) => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const REGLAS = CFG.reglas.map((r) => ({ grupo: r.grupo, any: r.cualquiera, all: r.todas, min: r.valor_min || 0 }));
const tiene = (t, p) => {
  const n = norm(p);
  return n.length <= 4 ? new RegExp(`\\b${n}\\b`).test(t) : t.includes(n);
};
// valor: el del proceso o contrato, para las reglas que tienen piso propio.
function grupos(texto, valor) {
  const t = norm(texto);
  const g = new Set();
  for (const r of REGLAS) {
    if (r.min && !((valor || 0) >= r.min)) continue;
    if (r.any ? r.any.some((p) => tiene(t, p)) : r.all.every((p) => tiene(t, p))) g.add(r.grupo);
  }
  return [...g];
}

// --- Consulta paginada ------------------------------------------------------
async function traer(dataset, params, tope = 20000) {
  const filas = [];
  for (let offset = 0; offset < tope; offset += 5000) {
    const qs = new URLSearchParams({ ...params, $limit: "5000", $offset: String(offset) });
    let lote = null;
    for (let i = 0; i < 4 && !lote; i++) {
      try {
        const r = await fetch(`${DS}/${dataset}.json?${qs}`, { signal: AbortSignal.timeout(180000) });
        if (r.ok) lote = await r.json();
        else await new Promise((res) => setTimeout(res, 5000 * (i + 1)));
      } catch {
        await new Promise((res) => setTimeout(res, 5000 * (i + 1)));
      }
    }
    if (!lote) throw new Error(`No respondio ${dataset}`);
    filas.push(...lote);
    if (lote.length < 5000) break;
  }
  return filas;
}

const corto = (s, n = 220) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
const num = (v) => {
  const n = Number(v);
  return isFinite(n) ? Math.round(n) : null;
};
const url = (u) => (u && typeof u === "object" ? u.url : u) || null;
// El enlace de SECOP solo cambia en el aviso (CO1.NTC.*): se guarda eso y el
// tablero rearma la URL. Ahorra ~100 bytes por fila.
const aviso = (u) => (String(url(u) || "").match(/noticeUID=(CO1\.NTC\.\d+)/) || [])[1] || null;
const definido = (s) => (s && !/^no defin/i.test(s) ? s : null);
const familias = (campo) => "(" + P.familias.map((f) => `${campo} like '${f}%'`).join(" OR ") + ")";
const fechaHace = (dias) => new Date(Date.now() - dias * 86400000).toISOString().slice(0, 10);
const fechaEn = (meses) => {
  const d = new Date();
  d.setMonth(d.getMonth() + meses);
  return d.toISOString().slice(0, 10);
};

// --- Mercado: adjudicaciones de TI del ultimo ano ---------------------------
async function adjudicaciones() {
  const filas = await traer("p6dx-8zbt", {
    $select:
      "id_del_proceso,entidad,nit_entidad,nombre_del_proveedor,nit_del_proveedor_adjudicado,valor_total_adjudicacion,precio_base," +
      "numero_de_lotes,respuestas_al_procedimiento,proveedores_unicos_con,fecha_adjudicacion,modalidad_de_contratacion," +
      "descripci_n_del_procedimiento,codigo_principal_de_categoria,urlproceso,departamento_entidad",
    $where:
      `adjudicado='Si' AND fecha_adjudicacion >= '${fechaHace(P.dias_adjudicaciones)}' AND ${familias("codigo_principal_de_categoria")} ` +
      `AND valor_total_adjudicacion >= ${P.valor_min} AND modalidad_de_contratacion not like 'Contratación directa%'`,
    $order: "fecha_adjudicacion DESC",
  });
  return filas.map((r) => {
    const valor = num(r.valor_total_adjudicacion);
    const base = num(r.precio_base);
    const lotes = num(r.numero_de_lotes) || 1;
    // Con varios lotes el valor adjudicado puede ser de uno solo: el descuento no se calcula.
    const descuento = lotes <= 1 && base && valor && valor <= base ? Math.round((1 - valor / base) * 1000) / 10 : null;
    return {
      id: r.id_del_proceso,
      ent: r.entidad,
      nit_ent: definido(r.nit_entidad),
      dep: definido(r.departamento_entidad),
      prov: r.nombre_del_proveedor,
      nit_prov: definido(r.nit_del_proveedor_adjudicado),
      valor,
      base,
      descuento,
      ofertas: num(r.proveedores_unicos_con) || num(r.respuestas_al_procedimiento) || null,
      fecha: (r.fecha_adjudicacion || "").slice(0, 10),
      mod: r.modalidad_de_contratacion,
      desc: corto(r.descripci_n_del_procedimiento, 150),
      grupos: grupos(r.descripci_n_del_procedimiento, base || valor),
      ntc: aviso(r.urlproceso),
    };
  });
}

// --- Anticipados: contratos de TI que vencen ------------------------------
async function vencen() {
  const filas = await traer("jbjy-vk9h", {
    $select:
      "id_contrato,proceso_de_compra,nombre_entidad,nit_entidad,proveedor_adjudicado,documento_proveedor,valor_del_contrato," +
      "fecha_de_inicio_del_contrato,fecha_de_fin_del_contrato,objeto_del_contrato,descripcion_del_proceso,estado_contrato," +
      "modalidad_de_contratacion,codigo_de_categoria_principal,urlproceso,el_contrato_puede_ser_prorrogado,departamento",
    $where:
      `fecha_de_fin_del_contrato between '${hoy}' and '${fechaEn(P.meses_vencen)}' AND ${familias("codigo_de_categoria_principal")} ` +
      `AND valor_del_contrato >= ${P.valor_min} AND tipodocproveedor != 'Cédula de Ciudadanía' ` +
      `AND estado_contrato not in ('terminado','cerrado','Cancelado','cancelado')`,
    $order: "fecha_de_fin_del_contrato ASC",
  });
  return filas
    .map((r) => {
      const texto = `${r.objeto_del_contrato || ""} ${r.descripcion_del_proceso || ""}`;
      return {
        id: r.id_contrato,
        proceso: r.proceso_de_compra,
        ent: r.nombre_entidad,
        nit_ent: definido(r.nit_entidad),
        dep: definido(r.departamento),
        prov: r.proveedor_adjudicado,
        valor: num(r.valor_del_contrato),
        inicio: (r.fecha_de_inicio_del_contrato || "").slice(0, 10),
        fin: (r.fecha_de_fin_del_contrato || "").slice(0, 10),
        objeto: corto(r.objeto_del_contrato || r.descripcion_del_proceso, 260),
        mod: r.modalidad_de_contratacion,
        prorrogable: r.el_contrato_puede_ser_prorrogado === "Si" || undefined,
        grupos: grupos(texto, num(r.valor_del_contrato)),
        ntc: aviso(r.urlproceso),
      };
    })
    .filter((x) => x.grupos.length);
}

// --- Anticipados: plan anual de adquisiciones -------------------------------
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
async function paa() {
  const anio = Number(hoy.slice(0, 4));
  const mesActual = Number(hoy.slice(5, 7));
  const meses = MESES.slice(mesActual - 1).map((m) => `'${m[0].toUpperCase() + m.slice(1)}'`);
  const filas = await traer(
    "9sue-ezhx",
    {
      $select:
        "id,annio,version_del_paa,nombre_entidad,nit_entidad,descripcion,valor_total_esperado,fecha_esperada_de_recepcion," +
        "fecha_esperada_de_inicio,modalidad,categorias_unspsc,nombre_del_contacto,correo_del_contacto,telefono_del_contacto,procesos_relacionados",
      $where:
        `((annio = '${anio}' AND fecha_esperada_de_recepcion in (${meses.join(",")})) OR annio = '${anio + 1}') ` +
        `AND (${P.familias.map((f) => `categorias_unspsc like '%${f.slice(3)}%'`).join(" OR ")}) ` +
        `AND valor_total_esperado::number >= ${P.valor_min} AND modalidad not like '%DIRECTA%'`,
    },
    60000,
  );
  // El dataset trae cada linea una vez por version del plan: se deja la ultima.
  const porId = new Map();
  for (const r of filas) {
    const v = Number(r.version_del_paa) || 0;
    const prev = porId.get(r.id);
    if (!prev || v > prev._v) porId.set(r.id, { ...r, _v: v });
  }
  // Una misma linea puede repetirse con otro id entre versiones: se agrupa por contenido.
  const vistos = new Set();
  const out = [];
  for (const r of porId.values()) {
    const clave = norm(`${r.nombre_entidad}|${r.descripcion}|${r.valor_total_esperado}`);
    if (vistos.has(clave)) continue;
    vistos.add(clave);
    const g = grupos(r.descripcion, Number(r.valor_total_esperado) || 0);
    if (!g.length) continue;
    out.push({
      id: r.id,
      anio: Number(r.annio),
      ent: r.nombre_entidad,
      nit_ent: definido(r.nit_entidad),
      desc: corto(r.descripcion, 260),
      valor: num(r.valor_total_esperado),
      mes: (r.fecha_esperada_de_recepcion || "").toLowerCase(),
      inicio: (r.fecha_esperada_de_inicio || "").toLowerCase(),
      mod: r.modalidad,
      contacto: definido(r.nombre_del_contacto),
      correo: definido(r.correo_del_contacto),
      telefono: definido(r.telefono_del_contacto),
      relacionado: definido(r.procesos_relacionados),
      grupos: g,
    });
  }
  return out.sort((a, b) => a.anio - b.anio || MESES.indexOf(a.mes) - MESES.indexOf(b.mes) || (b.valor || 0) - (a.valor || 0));
}

async function main() {
  let previo = null;
  if (existsSync(salida)) {
    try {
      previo = JSON.parse(readFileSync(salida, "utf8"));
    } catch {}
  }
  const horas = previo ? (Date.now() - Date.parse(previo.generado)) / 3600000 : Infinity;
  let mercado = previo;
  if (horas >= P.horas_cache || process.env.MERCADO_FORZAR) {
    const resultado = { generado: new Date().toISOString(), parametros: P };
    // Cada fuente por separado: si una falla, se conserva la de la vez anterior.
    for (const [llave, fn] of [["adjudicaciones", adjudicaciones], ["vencen", vencen], ["paa", paa]]) {
      try {
        resultado[llave] = await fn();
        console.log(`  ${llave}: ${resultado[llave].length}`);
      } catch (e) {
        console.warn(`  ${llave}: fallo (${e.message}); se conserva lo anterior`);
        resultado[llave] = previo?.[llave] || [];
        resultado[`${llave}_viejo`] = true;
      }
    }
    mercado = resultado;
    writeFileSync(salida + ".tmp", JSON.stringify(mercado));
    renameSync(salida + ".tmp", salida);
  } else {
    console.log(`Mercado: se reutiliza el de hace ${Math.round(horas)} h`);
  }
  if (mercado) {
    const datos = JSON.parse(readFileSync(datosPath, "utf8"));
    // En el tablero va solo un resumen; el detalle (mercado.json) se publica como
    // archivo aparte y la pagina lo descarga al abrir Mercado o Anticipados.
    datos.mercado = {
      generado: mercado.generado,
      adjudicaciones: mercado.adjudicaciones.length,
      vencen: mercado.vencen.length,
      paa: mercado.paa.length,
    };
    writeFileSync(datosPath + ".tmp", JSON.stringify(datos, null, 2));
    renameSync(datosPath + ".tmp", datosPath);
    console.log(
      `Mercado: ${mercado.adjudicaciones.length} adjudicaciones · ${mercado.vencen.length} contratos que vencen · ` +
        `${mercado.paa.length} líneas del plan anual · ${Math.round(Buffer.byteLength(JSON.stringify(mercado)) / 1024)} KB`,
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
