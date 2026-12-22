# Mi Centro (app propia)

Ventana para tu carpeta **Mi Centro** de Google Drive. Funciona en el navegador y se instala en Android como app.
Habla directo con Google desde tu teléfono o PC: no hay servidor intermedio y no depende de Claude.

## Archivos
- `index.html`, `styles.css`, `app.js`: la app (mismo diseño y funciones que la versión dentro de Claude).
- `config.js`: aquí va tu **ID de cliente** de Google (no es secreto).
- `manifest.webmanifest`, `sw.js`, `icons/`: para instalarla en el teléfono y abrirla sin internet con la última copia.

## Cómo funciona
- Entras con Google (permiso de ver y editar tus archivos de Drive). El permiso dura una hora; cuando vence, la app pide uno nuevo apenas tocas algo que use Drive (guardar, editar, crear, borrar, recargar) y sigue sola. Si la ventana de Google se bloquea, tocas **Entrar**.
- La primera vez eliges tu carpeta Mi Centro (busca las carpetas con ese nombre, o pegas el enlace).
- Editar reemplaza el contenido del mismo archivo; Drive guarda la versión anterior en el historial del archivo.
- Borrar manda a la papelera de Drive (30 días).
- Una copia de lo leído queda en el navegador de ese equipo, para verla sin internet.
- **Tarjetas del Inicio**: cuadros que armas tú, con título, enlace (se abre en una pestaña nueva; la app no lee el documento), texto libre o lista de chequeo, color, ícono e imagen propia opcional (se ve nítida, ideal para pixel art). Se escriben, mueven (arrastrar en el PC, menú en el teléfono) y borran desde el Inicio. **Ordenar Inicio** sube, baja o esconde los bloques. Todo queda en `00-alma/inicio.md`, en Markdown legible para ti y las otras IA, así se ve igual en todos tus equipos.
- **Enfoque**: reloj circular tipo Pomodoro (botón con el reloj arriba, o Enfoque en la barra del PC). Su estado queda solo en el navegador de ese equipo; no escribe nada en Drive.
- **Columna del PC ancho** (desde 1400 px): reloj de enfoque chico con el mismo estado que Enfoque, y una caja de idea rápida que guarda en `11-bandeja/`. En pantallas más angostas y en el teléfono no aparece.
- **Bóveda**: claves, notas y archivos privados cifrados con tu clave maestra (botón del candado arriba, o Bóveda en la barra del PC). Se cifra en el navegador con Web Crypto (AES-GCM de 256 bits; la llave sale de la clave maestra con PBKDF2-SHA-256 y 600.000 vueltas) y en Drive, carpeta `12-boveda/`, solo quedan archivos ilegibles. La clave maestra no se guarda en ningún lado; lo descifrado vive solo en la memoria de la pestaña. Se cierra sola a los 5 minutos sin uso, al salir de la sección o al dejar la app en segundo plano. Si se olvida la clave maestra, no hay recuperación.

## Publicar
Cualquier hosting de páginas estáticas sirve (Cloudflare Pages, GitHub Pages, Netlify). La dirección publicada
debe estar en **Orígenes autorizados de JavaScript** de tu cliente OAuth, por ejemplo `https://mi-centro.pages.dev`.
