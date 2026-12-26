# Política de cookies

_En vigor desde: {{EFFECTIVE_DATE}}_

## Qué son las cookies

Las cookies son pequeños archivos que un sitio web guarda en tu navegador y vuelve a
leer en visitas posteriores. Otras tecnologías parecidas (el almacenamiento local del
navegador o los scripts que leen detalles técnicos de él) funcionan de forma similar, y
esta política también las cubre. Naykit lo gestiona la persona indicada en el
[Aviso legal](/legal/es/notice); para saber cómo tratamos los datos personales y cuáles
son tus derechos, consulta la [Política de privacidad](/legal/es/privacy).

## En resumen

- **La aplicación (app.naykit.com)** solo usa lo que necesita para iniciar tu sesión,
  conservar tus ajustes y proteger el acceso frente a bots. Nos basamos en la excepción
  del artículo 22.2 de la Ley 34/2002 (LSSI-CE) para el almacenamiento estrictamente
  necesario para un servicio que has solicitado, por lo que la aplicación no pide
  consentimiento.
- **Nuestro sitio web (naykit.com, la página de inicio)** puede usar además cookies de
  **Google Analytics**, pero solo si pulsas **Accept** en el aviso. Hasta entonces no se
  carga nada de Google. Rechazarlas también es un solo clic.
- No usamos cookies publicitarias en ningún sitio.

## Cookies de la aplicación

| Nombre | Finalidad | Duración | Tipo |
|---|---|---|---|
| `__Host-tm_session` | Mantiene tu sesión iniciada. HttpOnly, Secure, SameSite=Lax; los scripts no pueden leerla | Hasta que cierras el navegador o la sesión. Solo si marcas **Keep me signed in** al iniciar sesión: 30 días, o hasta que cierres la sesión | Propia, necesaria para iniciar sesión |
| `__Host-tm_google` | Solo mientras inicias sesión con Google: guarda el estado de ese inicio de sesión para que nadie pueda secuestrarlo. HttpOnly, Secure, SameSite=Lax | 10 minutos, se borra cuando termina el inicio de sesión | Propia, de seguridad |

## Almacenamiento en tu navegador (no son cookies)

La aplicación guarda también algunos ajustes en el almacenamiento local de tu navegador
para funcionar como la dejaste. Nunca salen de tu dispositivo.

| Clave | Finalidad |
|---|---|
| `tm_theme` | Tema claro u oscuro |
| `tm_last_board_id` | El tablero que se abrirá la próxima vez |
| `tm_speech_lang` | Idioma de la entrada por voz |
| `tm_skin`, `tm_time_tab`, `tm_only_mine`, `tm_team_mode` | Aspecto de la aplicación, última pestaña de tiempo y filtros del tablero |
| `tm_notify`, `tm_notify_fired` | Si activaste los recordatorios y cuáles se mostraron ya |
| otras claves `tm_…` | Sugerencias que cerraste (por ejemplo, la del asistente de IA) |
| `chunk-reload` (almacenamiento de sesión, se borra al cerrar la pestaña) | Cuándo se recargó la aplicación tras una actualización, para no hacerlo dos veces seguidas |
| `verify-banner-dismissed` (almacenamiento de sesión, se borra al cerrar la pestaña) | Que ocultaste por ahora el aviso «confirma tu correo» |

La aplicación registra un service worker para que puedas instalarla como aplicación
(PWA). No guarda nada y no hace que la aplicación funcione sin conexión.

## Comprobación antibots

En el registro, el inicio de sesión, el restablecimiento de la contraseña, cuando un
asistente de IA pide conectarse y en el formulario de contacto, Cloudflare Turnstile
comprueba que no eres un bot. No instala ninguna cookie. Su propio marco
(challenges.cloudflare.com) guarda una entrada, `cf.turnstile.u`, en el almacenamiento
local de ese marco (observado con un perfil de navegador nuevo el 13 de diciembre de
2026); nosotros nunca la leemos. Su script se ejecuta en tu navegador y envía a
Cloudflare señales técnicas (tu dirección IP, la huella TLS, el agente de usuario y el
sitio en el que se ejecuta). Solo lo usamos para proteger esos formularios. En el sitio
web, su script solo se carga cuando llegas al formulario de contacto. Cloudflare usa
además esas señales como responsable independiente para mejorar su detección de bots
(consulta el apartado 4 de la [Política de privacidad](/legal/es/privacy) y el
[anexo de privacidad de Turnstile](https://www.cloudflare.com/turnstile-privacy-policy/)
de Cloudflare).

## Informes de errores

Si la aplicación falla, tu navegador envía un informe a nuestro propio servidor (mensaje
de error, traza de la pila, ruta de la página sin parámetros y versión de la aplicación).
No lee ni envía detalles de tu dispositivo: ni navegador, sistema operativo, tipo de
dispositivo, tamaño de pantalla, idioma, zona horaria o página de procedencia. Nuestro
servidor comprueba el informe, elimina todo lo demás y lo pasa a Sentry, de modo que
Sentry no ve tu dirección IP. Para esto no se guarda nada en tu navegador, y el informe no
contiene datos de cuenta, cookies ni contenido. Los detalles están en el apartado 2 de la
[Política de privacidad](/legal/es/privacy).

## Analítica del sitio web (solo con tu consentimiento)

En la página de inicio naykit.com, si pulsas **Accept**, Google Analytics 4 cuenta las
visitas y qué partes de la página se usan (por ejemplo, qué botón o pregunta se abrió). No
funciona en la aplicación ni recibe datos de cuenta.

| Nombre | Finalidad | Duración | Tipo |
|---|---|---|---|
| `_ga` | Distingue las visitas de un mismo navegador | Hasta 13 meses (400 días, el máximo del navegador) desde tu última visita; se borra cuando la rechazas o en tu primera visita a naykit.com después de que caduque tu consentimiento | Instalada en naykit.com por Google Analytics, que trata los datos por nuestra cuenta; de analítica, solo con consentimiento |
| `_ga_<id>` | Conserva el estado de la visita actual | Hasta 13 meses (400 días, el máximo del navegador) desde tu última visita; se borra cuando la rechazas o en tu primera visita a naykit.com después de que caduque tu consentimiento | Instalada en naykit.com por Google Analytics, que trata los datos por nuestra cuenta; de analítica, solo con consentimiento |

Google Analytics instala estas cookies para naykit.com y sus subdominios, por lo que tu
navegador las envía también a la aplicación (app.naykit.com); la aplicación nunca las lee
ni las usa, y no podemos impedir que la etiqueta de Google elija ese alcance. Tu elección
se guarda en el almacenamiento local de tu navegador (`naykit_consent`); volvemos a
preguntarte al cabo de un año, para no hacerlo en cada visita. Hemos desactivado Google
Signals, las funciones publicitarias y el uso compartido de datos con Google. Google
conserva los datos de eventos y de usuario 2 meses; solo los informes agregados se guardan
más tiempo.

Google Ireland Ltd trata los datos por nuestra cuenta, y Google LLC (EE. UU.) puede
recibirlos. Esa transferencia se basa en la decisión de adecuación del Marco de Privacidad
de Datos UE-EE. UU. (RGPD, art. 45; Google LLC figura en la
[lista del Marco de Privacidad de Datos](https://www.dataprivacyframework.gov/list)) y en
las cláusulas contractuales tipo de las condiciones de tratamiento de datos de Google
(RGPD, art. 46.2.c). Consulta el apartado 4 de la
[Política de privacidad](/legal/es/privacy).

**Cambia o retira tu elección** en cualquier momento:
[abre la configuración de cookies](/#cookie-settings) (también al final de la página de
inicio). «Reject» detiene Google Analytics (la página se recarga si estaba activo) y borra
las cookies `_ga`. También puedes borrarlas en los ajustes de tu navegador.

## Gestionar las cookies

Puedes borrar las cookies y el almacenamiento local en los ajustes de tu navegador. Si
borras `__Host-tm_session`, se cierra tu sesión.

Si cambia lo que guardamos o el motivo, actualizaremos esta política y, en el caso de las
cookies de analítica, volveremos a pedirte tu elección.

Preguntas: [privacy@naykit.com](mailto:privacy@naykit.com).
