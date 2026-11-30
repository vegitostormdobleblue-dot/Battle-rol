# Battle-rol

Guías de Battle Rol (BR): `Battle rol-1` a `Battle-rol 4`.

## MCP revisor

[`mcp-revisor/`](mcp-revisor/) es un servidor MCP con un único propósito: revisar textos de BR.
Tiene dos herramientas, `revisar_contenido` y `revisar_falacias`. Corre en tu computadora (stdio) o
en Cloudflare Workers como conector de claude.ai: el archivo para pegar en el panel es
[`mcp-revisor/cloudflare/br-revisor-worker.js`](mcp-revisor/cloudflare/br-revisor-worker.js).
Instalación y uso en su [README](mcp-revisor/README.md).

## MCP Fable (Puter)

[`mcp-fable/worker.js`](mcp-fable/worker.js) es un Worker de Cloudflare que pregunta a Claude Fable 5.2
a través de Puter. Admite varias cuentas de Puter (`PUTER_AUTH_TOKEN_1`, `PUTER_AUTH_TOKEN_2`, …):
cuando una se queda sin saldo, sigue sola con la siguiente. Las instrucciones están al principio del archivo.
