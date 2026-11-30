// worker.js — MCP para Cloudflare Workers: pregunta a Claude Fable 5.2 a través de Puter.
// Todo en uno, sin dependencias. Pégalo entero en el editor del Worker.
//
// VARIAS CUENTAS: cuando una cuenta de Puter se queda sin saldo, sigue sola con la siguiente.
//
// Secretos que debes crear en el Worker (Settings → Variables and Secrets → tipo Secret):
//   PUTER_AUTH_TOKEN_1   token de tu primera cuenta de Puter
//   PUTER_AUTH_TOKEN_2   token de la segunda cuenta
//   PUTER_AUTH_TOKEN_3   … y así las que quieras (el orden lo marca el número)
//   CLAVE_ACCESO         una contraseña larga que inventes tú (protege tu saldo)
//
// También sirven el secreto antiguo PUTER_AUTH_TOKEN (cuenta principal, va primero)
// y PUTER_AUTH_TOKENS con varios tokens separados por comas.
//
// Dirección del MCP:  https://TU-WORKER.workers.dev/mcp/TU_CLAVE_ACCESO

const API = "https://api.puter.com";
const MODELO = "claude-fable-5-2";
const PRECIO_ENTRADA = 8 / 1_000_000; // dólares por token de entrada
const PRECIO_SALIDA = 40 / 1_000_000; // dólares por token de salida
const VERSIONES = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

// Cuánto se salta una cuenta que falló (se vuelve a probar si todas las demás fallan).
const PAUSA_LARGA = 60 * 60 * 1000; // sin saldo o token malo: 1 hora
const PAUSA_CORTA = 60 * 1000; // demasiadas peticiones seguidas: 1 minuto

// ---------- Cuentas ----------

// Lee todos los tokens de los secretos, en orden y sin repetidos.
function leerCuentas(env) {
  const cuentas = [];
  const agregar = (nombre, token) => {
    token = typeof token === "string" ? token.trim() : "";
    if (token && !cuentas.some((c) => c.token === token)) cuentas.push({ nombre, token });
  };
  agregar("PUTER_AUTH_TOKEN", env.PUTER_AUTH_TOKEN);
  Object.keys(env)
    .map((k) => k.match(/^PUTER_AUTH_TOKEN_(\d+)$/))
    .filter(Boolean)
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .forEach((m) => agregar(m[0], env[m[0]]));
  String(env.PUTER_AUTH_TOKENS || "")
    .split(/[\s,;]+/)
    .forEach((t, i) => agregar(`PUTER_AUTH_TOKENS n.º ${i + 1}`, t));
  return cuentas;
}

// Recuerda qué cuentas fallaron hace poco, para no gastar tiempo probándolas primero.
// Vive en la memoria del Worker: se borra sola cuando Cloudflare lo reinicia.
const enPausa = new Map(); // token → hasta cuándo (ms)

function pausar(cuenta, duracion) {
  enPausa.set(cuenta.token, Date.now() + duracion);
}

// Primero las cuentas que no han fallado; las pausadas, al final por si acaso.
function ordenarCuentas(cuentas) {
  const ahora = Date.now();
  const pausada = (c) => (enPausa.get(c.token) || 0) > ahora;
  return [...cuentas.filter((c) => !pausada(c)), ...cuentas.filter(pausada)];
}

// ¿El error es de ESTA cuenta (y entonces otra cuenta puede salvarlo)? Devuelve la pausa o null.
function pausaPorError(error) {
  const codigo = String(error?.codigo ?? "");
  const mensaje = String(error?.message ?? "");
  // Fallos del proveedor de Puter (upstream_*) son iguales en todas las cuentas.
  if (codigo.startsWith("upstream_")) return null;
  const sinSaldo = ["insufficient_funds", "subscription_required", "token_missing", "token_auth_failed", "token_invalid"];
  if (sinSaldo.includes(codigo) || [401, 402, 403].includes(error?.estado)) return PAUSA_LARGA;
  if (/usage-limited|insufficient.?funds|usage limit/i.test(mensaje)) return PAUSA_LARGA;
  if (["too_many_requests", "credits_reserved"].includes(codigo) || error?.estado === 429) return PAUSA_CORTA;
  return null; // error de la petición (pregunta mal formada, etc.): no sirve cambiar de cuenta
}

// ---------- Puter ----------

function explicarError(codigo, mensaje) {
  const ayuda = {
    token_missing: "No se envió el token de Puter.",
    token_auth_failed: "El token de Puter no es válido o caducó.",
    insufficient_funds: "Se acabó el saldo de esta cuenta de Puter este mes.",
    subscription_required: "Esta función de Puter necesita un plan de pago.",
    too_many_requests: "Demasiadas peticiones seguidas a esta cuenta.",
    credits_reserved: "El saldo está reservado por otras peticiones que siguen en curso.",
  }[codigo];
  return `${ayuda ? ayuda + " " : ""}[${codigo}] ${mensaje}`;
}

// Error de Puter con su código y su estado HTTP, para decidir si se cambia de cuenta.
class ErrorPuter extends Error {
  constructor(mensaje, codigo, estado) {
    super(mensaje);
    this.codigo = codigo;
    this.estado = estado;
  }
}

async function pedirJSON(url, opciones) {
  const resp = await fetch(url, opciones);
  const texto = await resp.text();
  let datos;
  try {
    datos = JSON.parse(texto);
  } catch {
    throw new ErrorPuter(`Puter respondió algo que no es JSON (HTTP ${resp.status}): ${texto.slice(0, 300)}`, "", resp.status);
  }
  if (!resp.ok || datos.success === false) {
    const info = typeof datos.error === "object" && datos.error ? datos.error : {};
    const codigo = datos.code || info.code || resp.status;
    const mensaje = datos.message || info.message || (typeof datos.error === "string" ? datos.error : texto.slice(0, 300));
    // /drivers/call a veces responde HTTP 200 con el error dentro: el estado real va en el cuerpo.
    const estado = Number(info.status || datos.status) || resp.status;
    throw new ErrorPuter(explicarError(codigo, mensaje), codigo, estado);
  }
  return datos;
}

// Puter marca usage_limited cuando el saldo cortó la respuesta antes de terminar.
function cortadaPorSaldo(datos) {
  const r = datos?.result ?? datos;
  return [datos, r, r?.message].some((x) => x?.usage_limited === true);
}

function sacarTexto(resultado) {
  // El texto puede venir como cadena o como lista de bloques.
  const contenido = resultado?.message?.content ?? resultado?.content ?? resultado;
  const texto =
    typeof contenido === "string"
      ? contenido
      : Array.isArray(contenido)
        ? contenido.filter((b) => typeof b?.text === "string").map((b) => b.text).join("\n")
        : JSON.stringify(contenido);
  return texto || "(Fable no devolvió texto. Puede que el tope se gastara pensando: sube max_tokens.)";
}

// Coste aproximado, si Puter devuelve el uso.
function calcularCoste(resultado) {
  const u = resultado?.usage;
  if (!u) return null;
  const lista = Array.isArray(u) ? u : null;
  const suma = (re) => lista.filter((x) => re.test(x.type)).reduce((s, x) => s + (x.amount || 0), 0);
  const entrada = lista ? suma(/input/) : (u.input_tokens ?? u.prompt_tokens ?? 0);
  const salida = lista ? suma(/output/) : (u.output_tokens ?? u.completion_tokens ?? 0);
  const dolares = entrada * PRECIO_ENTRADA + salida * PRECIO_SALIDA;
  return `Tokens: ${entrada} de entrada, ${salida} de salida. Coste aprox.: ${dolares.toFixed(4)} $`;
}

async function preguntarAFable(args, env) {
  const { pregunta, instrucciones, max_tokens } = args;
  if (typeof pregunta !== "string" || !pregunta.trim()) throw new Error("Falta la pregunta.");
  const mensajes = [];
  if (instrucciones) mensajes.push({ role: "system", content: instrucciones });
  mensajes.push({ role: "user", content: pregunta });
  const cuerpo = JSON.stringify({
    interface: "puter-chat-completion",
    driver: "ai-chat",
    method: "complete",
    args: { messages: mensajes, model: env.FABLE_MODEL || MODELO, max_tokens: max_tokens || 2000 },
  });

  const cuentas = ordenarCuentas(leerCuentas(env));
  const avisos = []; // qué cuentas se saltaron y por qué
  let aMedias = null; // respuesta que el saldo cortó, por si ninguna otra cuenta puede

  for (const cuenta of cuentas) {
    let datos;
    try {
      datos = await pedirJSON(`${API}/drivers/call`, {
        method: "POST",
        headers: { "Content-Type": "text/plain;actually=json", Authorization: `Bearer ${cuenta.token}` },
        body: cuerpo,
      });
    } catch (error) {
      const pausa = pausaPorError(error);
      if (!pausa) throw new Error(`${cuenta.nombre}: ${error.message}`);
      pausar(cuenta, pausa);
      avisos.push(`${cuenta.nombre}: ${error.message}`);
      continue; // ← aquí se pasa a la siguiente cuenta
    }

    const resultado = datos.result ?? datos;
    const coste = calcularCoste(resultado);
    const pie = ["", "---", `Cuenta usada: ${cuenta.nombre}`, coste].filter((x) => x !== null);
    if (avisos.length) pie.push("Cuentas saltadas:", ...avisos.map((a) => `- ${a}`));
    const respuesta = sacarTexto(resultado) + "\n" + pie.join("\n");

    if (cortadaPorSaldo(datos)) {
      // El saldo se acabó a mitad de respuesta: se repite entera con la siguiente cuenta.
      pausar(cuenta, PAUSA_LARGA);
      avisos.push(`${cuenta.nombre}: el saldo se acabó a mitad de la respuesta.`);
      aMedias = respuesta;
      continue;
    }

    enPausa.delete(cuenta.token);
    return respuesta;
  }

  if (aMedias) {
    return `${aMedias}\n\nAVISO: respuesta INCOMPLETA: la cuenta se quedó sin saldo a mitad y no queda otra cuenta con saldo.`;
  }
  throw new Error(`Ninguna cuenta de Puter pudo responder (${cuentas.length} probadas):\n- ${avisos.join("\n- ")}`);
}

async function verSaldo(args, env) {
  // Puter da los importes en microcentavos: 0,01 $ = 1.000.000.
  const usd = (n) => (typeof n === "number" ? `${(n / 100_000_000).toFixed(4)} $` : "?");
  const cuentas = leerCuentas(env);

  const informes = await Promise.all(
    cuentas.map(async (cuenta) => {
      try {
        const datos = await pedirJSON(`${API}/metering/usage`, {
          headers: { Authorization: `Bearer ${cuenta.token}` },
        });
        const a = datos.allowanceInfo || datos.allowance_info || {};
        const lineas = [`${cuenta.nombre}:`];
        if (a.monthUsageAllowance !== undefined) lineas.push(`  Saldo gratis del mes: ${usd(a.monthUsageAllowance)}`);
        if (a.remaining !== undefined) lineas.push(`  Le queda: ${usd(a.remaining)}`);
        if (datos.total !== undefined) lineas.push(`  Gastado este mes: ${usd(datos.total)}`);
        const queda = typeof a.remaining === "number" ? a.remaining : null;
        if (queda !== null && queda <= 0) pausar(cuenta, PAUSA_LARGA);
        if (args.detalle || lineas.length === 1) {
          lineas.push("  Datos completos (microcentavos):", JSON.stringify(datos, null, 1).slice(0, 3000));
        }
        return { lineas, queda };
      } catch (error) {
        const pausa = pausaPorError(error);
        if (pausa) pausar(cuenta, pausa);
        return { lineas: [`${cuenta.nombre}: no se pudo leer el saldo. ${error.message}`], queda: null };
      }
    }),
  );

  const total = informes.reduce((s, i) => s + (i.queda > 0 ? i.queda : 0), 0);
  const conSaldo = informes.filter((i) => i.queda > 0).length;
  const orden = ordenarCuentas(cuentas); // después de leer saldos: las que están a 0 ya van al final
  return [
    `Cuentas configuradas: ${cuentas.length}. Con saldo: ${conSaldo}. Saldo total que queda: ${usd(total)}`,
    `La próxima pregunta irá primero a: ${orden[0]?.nombre ?? "—"}`,
    "",
    ...informes.flatMap((i) => [...i.lineas, ""]),
  ].join("\n");
}

// ---------- Herramientas ----------

const HERRAMIENTAS = [
  {
    name: "preguntar_a_fable",
    title: "Preguntar a Claude Fable 5.2",
    description:
      "Envía una pregunta a Claude Fable 5.2 a través de Puter y devuelve su respuesta. " +
      "Si una cuenta de Puter se queda sin saldo, sigue automáticamente con la siguiente. " +
      "Cada llamada gasta saldo de Puter (8 $ / 40 $ por millón de tokens): úsala solo cuando haga falta.",
    inputSchema: {
      type: "object",
      properties: {
        pregunta: { type: "string", description: "La pregunta o tarea para Fable." },
        instrucciones: {
          type: "string",
          description: "Instrucciones de sistema opcionales, por ejemplo: 'Responde en español y en 3 líneas'.",
        },
        max_tokens: {
          type: "integer",
          minimum: 256,
          maximum: 32000,
          description: "Tope de tokens de la respuesta, incluido el razonamiento. Por defecto 2000.",
        },
      },
      required: ["pregunta"],
    },
    ejecutar: preguntarAFable,
  },
  {
    name: "ver_saldo_puter",
    title: "Ver saldo de Puter",
    description: "Muestra el saldo y el gasto del mes de cada cuenta de Puter configurada, y el total.",
    inputSchema: {
      type: "object",
      properties: {
        detalle: { type: "boolean", description: "Incluir los datos completos que devuelve Puter. Por defecto no." },
      },
    },
    ejecutar: verSaldo,
  },
];

// ---------- Protocolo MCP (JSON-RPC por HTTP) ----------

async function atender({ id, method, params }, env) {
  switch (method) {
    case "initialize": {
      const pedida = params?.protocolVersion;
      return {
        protocolVersion: VERSIONES.includes(pedida) ? pedida : VERSIONES[0],
        capabilities: { tools: {} },
        serverInfo: { name: "fable-puter", version: "1.1.0" },
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: HERRAMIENTAS.map(({ ejecutar, ...h }) => h) };
    case "tools/call": {
      const herramienta = HERRAMIENTAS.find((h) => h.name === params?.name);
      if (!herramienta) throw { code: -32602, message: `Herramienta desconocida: ${params?.name}` };
      try {
        const texto = await herramienta.ejecutar(params.arguments || {}, env);
        return { content: [{ type: "text", text: texto }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: String(error?.message || error) }] };
      }
    }
    default:
      throw { code: -32601, message: `Método no soportado: ${method}` };
  }
}

async function responderMensaje(mensaje, env) {
  if (mensaje?.id === undefined) return null; // notificación o respuesta: no se contesta
  try {
    return { jsonrpc: "2.0", id: mensaje.id, result: (await atender(mensaje, env)) ?? {} };
  } catch (error) {
    return {
      jsonrpc: "2.0",
      id: mensaje.id,
      error: { code: error?.code ?? -32603, message: error?.message ?? String(error) },
    };
  }
}

const json = (cuerpo, estado = 200) =>
  new Response(JSON.stringify(cuerpo), { status: estado, headers: { "Content-Type": "application/json" } });

// Compara textos sin filtrar cuánto se parecen por el tiempo de respuesta.
function iguales(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diferencia = 0;
  for (let i = 0; i < a.length; i++) diferencia |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diferencia === 0;
}

export default {
  async fetch(request, env) {
    if (!leerCuentas(env).length || !env.CLAVE_ACCESO) {
      return new Response(
        "Faltan secretos en el Worker: al menos un token de Puter (PUTER_AUTH_TOKEN_1, PUTER_AUTH_TOKEN_2…) y CLAVE_ACCESO.",
        { status: 500 },
      );
    }

    // Solo responde en /mcp/TU_CLAVE_ACCESO, o en /mcp con "Authorization: Bearer TU_CLAVE_ACCESO".
    const url = new URL(request.url);
    const claveRuta = url.pathname.startsWith("/mcp/") ? decodeURIComponent(url.pathname.slice(5)) : null;
    const claveCabecera = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const autorizado =
      (claveRuta !== null && iguales(claveRuta, env.CLAVE_ACCESO)) ||
      (url.pathname === "/mcp" && iguales(claveCabecera, env.CLAVE_ACCESO));
    if (!autorizado) return new Response("No encontrado", { status: 404 });

    if (request.method !== "POST") {
      return new Response("Este MCP solo acepta POST.", { status: 405, headers: { Allow: "POST" } });
    }

    let cuerpo;
    try {
      cuerpo = await request.json();
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } }, 400);
    }

    if (Array.isArray(cuerpo)) {
      const respuestas = (await Promise.all(cuerpo.map((m) => responderMensaje(m, env)))).filter(Boolean);
      return respuestas.length ? json(respuestas) : new Response(null, { status: 202 });
    }
    const respuesta = await responderMensaje(cuerpo, env);
    return respuesta ? json(respuesta) : new Response(null, { status: 202 });
  },
};
