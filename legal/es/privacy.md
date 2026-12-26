# Política de privacidad

_En vigor desde: {{EFFECTIVE_DATE}}_

Esta política explica qué datos personales trata Naykit, por qué, durante cuánto
tiempo, quién más los recibe y cuáles son tus derechos. Sigue el Reglamento General
de Protección de Datos de la UE (RGPD) y la Ley Orgánica 3/2018 (LOPDGDD).

En resumen: guardamos lo que el servicio necesita para funcionar, almacenamos tu
cuenta y tu contenido en la UE, no los vendemos, no los usamos para publicidad, no
miramos tus tableros y los borramos cuando eliminas tu cuenta.

## 1. Quién es el responsable

**Responsable del tratamiento:** {{OWNER_NAME}}, NIF {{NIF}}, {{ADDRESS}}, España.
**Contacto de privacidad:** [privacy@naykit.com](mailto:privacy@naykit.com)

No se ha nombrado un delegado de protección de datos; no es obligatorio para este
servicio. Escribe al contacto de privacidad para cualquier cuestión sobre esta
política.

**Cuando usas Naykit en tu actividad profesional** e introduces datos de otras
personas (por ejemplo clientes, sus tarifas o miembros de tu equipo), el
responsable de esos datos eres tú y nosotros los tratamos por tu cuenta como
encargados. Esa relación la regula el
[Contrato de encargo de tratamiento](/legal/es/dpa).

## 2. Qué tratamos y por qué

| Datos | Finalidad | Base jurídica (RGPD, art. 6) |
|---|---|---|
| **Cuenta:** correo electrónico, contraseña (guardada solo como hash PBKDF2 con sal), nombre visible y avatar si los pones, fecha de creación de la cuenta, función en una cuenta (titular, miembro, observador) | Crear y proteger tu cuenta, iniciar tu sesión | Contrato (6.1.b) |
| **Tu contenido:** tableros, columnas, tareas, listas de pasos, enlaces, clientes y tarifas, registros de tiempo, sesiones Pomodoro terminadas, transcripciones de notas de voz, ajustes | Prestar el servicio que usas | Contrato (6.1.b) |
| **Conexiones:** las claves de API y conexiones de clientes de IA (OAuth) que creas, guardadas como hash; sus nombres, permisos y último uso; un registro de las acciones realizadas a través de ellas (herramienta, hora, resultado y, si una acción se rechaza, un código de error, nunca su contenido ni sus argumentos) | Permitir que asistentes y herramientas de IA actúen en tus tableros y que veas qué han hecho | Contrato (6.1.b) |
| **Tu clave de API de Anthropic** (opcional) | Organizar notas de voz con Claude usando tu propia clave | Contrato (6.1.b); la clave se guarda cifrada (AES-256-GCM) |
| **Dispositivos con sesión iniciada:** de cada sesión de navegador, cuándo empezó, cuándo estuvo activa por última vez y el agente de usuario del navegador (para mostrarte tus dispositivos y permitirte cerrar una sesión) | Proteger tu cuenta; que puedas ver y cerrar sesiones | Contrato e interés legítimo en la seguridad (6.1.b, 6.1.f) |
| **Preferencias de correo y dispositivos de acceso:** qué correos opcionales quieres (avisos de nuevos accesos y conexiones, recordatorio del temporizador y su umbral, avisos de presupuesto, correos de primeros pasos) y cuándo lo cambiaste por última vez; para los titulares de cuenta, qué avisos de presupuesto ya se enviaron de cada cliente y tablero (para enviar cada uno solo una vez); de cada dispositivo desde el que accedes, una etiqueta de la familia del navegador y el sistema operativo (por ejemplo «Chrome en Windows», guardada como hash, sin dirección IP) con la primera y la última vez que se vio | Enviarte los correos que elegiste; avisarte de un acceso desde un dispositivo que no habíamos visto en tu cuenta | Contrato e interés legítimo en la seguridad (6.1.b, 6.1.f) |
| **Acceso con Google** (solo si usas «Continue with Google»): el identificador que Google da a tu cuenta de Google para nuestra aplicación y la dirección de correo que Google confirmó, tal como era cuando la conectaste; cuándo la conectaste | Permitirte iniciar sesión con tu cuenta de Google; vincularla a tu acceso | Contrato (6.1.b). Solo pedimos a Google tu dirección de correo (permisos `openid` y `email`), nunca tus contactos, archivos o perfil. Puedes desconectarla en los ajustes |
| **Aceptación de las condiciones:** versión y hora | Acreditar qué aceptaste y cuándo | Obligación legal e interés legítimo (6.1.c, 6.1.f) |
| **Datos técnicos:** dirección IP, agente de usuario del navegador, hora de la petición, ruta y parámetros de la dirección (también en las visitas al sitio web; por ejemplo, un enlace para darse de baja con un clic lleva un código que identifica tu acceso y el tipo de correo) | Mantener seguro el servicio: límites de peticiones, comprobaciones antibots (registro, inicio de sesión, restablecer la contraseña, conectar un asistente de IA, formulario de contacto), prevención de abusos, registros de corta duración | Interés legítimo en la seguridad (6.1.f) |
| **Informes de errores:** mensaje de error, traza de la pila, ruta de la página o de la API (sin parámetros y con los identificadores sustituidos), rutas de las peticiones recientes y versión de la aplicación | Encontrar y corregir errores | Interés legítimo (6.1.f). No enviamos usuario, correo, IP, cookies, cuerpos de peticiones ni contenido, ni detalles de tu dispositivo (navegador, sistema operativo, tipo de dispositivo, pantalla, idioma, zona horaria). Los informes de tu navegador llegan primero a nuestro servidor, que los comprueba, elimina todo lo demás y los pasa a Sentry, de modo que Sentry no ve tu dirección IP. La ubicación que Sentry deduzca de la dirección de origen de un informe es la de la red de Cloudflare, no la tuya |
| **Analítica del sitio web** (solo en la página de inicio naykit.com y solo si aceptas en el aviso de cookies): páginas y partes de la página que usas, título y dirección de la página, ubicación aproximada, tipo y versión del dispositivo y del navegador, tamaño de pantalla, idioma del navegador y los identificadores aleatorios de cliente y de visita de Google, mediante cookies de Google Analytics (consulta la [Política de cookies](/legal/es/cookies)) | Entender qué partes del sitio web ayudan, para mejorarlo | Consentimiento (6.1.a), que puedes retirar en cualquier momento con «Cookie settings» en la página de inicio. No se usa en la aplicación; sin datos de cuenta ni funciones publicitarias |
| **Correos de primeros pasos** (solo si marcas la casilla al registrarte o los activas en Settings → Notifications): tu dirección de correo y si has dado los primeros pasos (una tarea propia, tiempo registrado, un asistente de IA conectado), para que el único correo de seguimiento indique solo los pasos que faltan | Enviarte un correo de bienvenida y, como máximo, otro con consejos sobre el producto gratuito que ya usas | Consentimiento (6.1.a). Desactivados salvo que los actives; puedes desactivarlos en cualquier momento en los ajustes o con el enlace de un clic de cada uno de esos correos. Sin ofertas, precios ni seguimiento |
| **Mensajes de soporte** que nos envías, por correo o con el formulario de contacto del sitio web (tu dirección de correo, tu mensaje y, si lo das, tu nombre) | Responderte | Contrato (6.1.b) si eres usuario y preguntas por tu cuenta; en los demás casos, nuestro interés legítimo en responder a quien nos escribe (6.1.f). Los mensajes del formulario no se guardan en nuestra base de datos: se envían por correo a nuestro buzón (ver apartado 4), y el formulario está protegido por la comprobación antibots (Turnstile) |

**Qué datos son necesarios.** Para crear una cuenta necesitas una dirección de
correo y una contraseña, o una cuenta de Google. Sin ellos no podemos prestarte el
servicio. Todo lo demás (contenido, conexiones, una clave de Anthropic, correos
opcionales, cookies de analítica) lo decides tú.

**De dónde proceden los datos.** En su mayoría, de ti. En dos casos proceden de otra
persona o entidad:

- **Si el titular de una cuenta te añadió como miembro u observador,** nos dio tu
  dirección de correo, tu función, qué clientes suyos puedes ver y una primera
  contraseña. Tu acceso forma parte de la cuenta del titular (ver apartado 6).
- **Si usas «Continue with Google»,** Google nos da el identificador de tu cuenta de
  Google y la dirección de correo que ha confirmado.

No tomamos decisiones sobre ti basadas únicamente en un tratamiento automatizado ni
elaboramos perfiles. Los correos que enviamos: para verificar tu dirección,
restablecer una contraseña y confirmar cambios de seguridad (contraseña cambiada,
cuenta o acceso eliminados, alta o baja en una cuenta, cambio de función); los avisos
y recordatorios opcionales que puedes desactivar en Settings → Notifications o con el
enlace de cada uno de esos correos (avisos de nuevos accesos y conexiones, un
temporizador que sigue en marcha y, solo a los titulares de cuenta, avisos cuando el
presupuesto de un cliente o tablero llega al 80 % y cuando se agota, con las horas o
importes usados); y, solo si los pediste, los correos de primeros pasos descritos
arriba. Sin píxeles ni enlaces de seguimiento. Cualquier otro correo comercial, solo
con tu consentimiento aparte (hoy no enviamos ninguno).

**No miramos tu contenido.** Nuestras herramientas de administración muestran
metadatos de la cuenta (identificadores, fechas, recuentos), no tableros ni tareas.
Solo accedemos al contenido cuando nos lo pides en una consulta de soporte o cuando
la ley lo exige.

## 3. Cuánto tiempo los conservamos

| Datos | Conservación |
|---|---|
| Cuenta y contenido | Hasta que los borres o elimines tu cuenta. El borrado es inmediato en la base de datos activa. |
| Copias de seguridad | Copias diarias en la UE, cada una cifrada con nuestra propia clave (AES-256-GCM) antes de guardarla, conservadas 30 días y después borradas. Una cuenta eliminada desaparece de todas las copias en 30 días. |
| Identificadores de accesos eliminados | 90 días, solo para volver a eliminarlos si alguna vez hay que restaurar una copia; se borran con la siguiente eliminación de cuenta posterior a ese plazo. Sin correo ni contenido. |
| Registro de actividad de las conexiones | 90 días, después se borra automáticamente. |
| Dispositivos con sesión iniciada | Una sesión funciona hasta que la cierras (o cierras todas), como máximo 30 días. Tu navegador borra la cookie de sesión al cerrarse, salvo que marcaras «Keep me signed in» (consulta la Política de cookies). El registro de una sesión terminada (horas y agente de usuario) se borra la próxima vez que inicias sesión, o con tu acceso o tu cuenta. |
| Preferencias de correo (incluida tu elección sobre los correos de primeros pasos) | Hasta que elimines tu acceso o tu cuenta. |
| Etiquetas de los dispositivos de acceso | Se borran en tu siguiente inicio de sesión cuando el dispositivo lleva un año sin usarse, o con tu acceso o tu cuenta. |
| Contadores de envío de correos (un hash con clave de la dirección, el tipo de correo y el día; sin contenido) | Unos tres días (se eliminan cuando se envían correos posteriores). |
| Registro de administración (identificadores de cuentas consultadas o eliminadas a petición) | 2 años. |
| Registros de seguridad (IP, ruta) en nuestro proveedor de alojamiento | Como máximo 7 días (el plazo más largo que Cloudflare Workers Logs los conserva). |
| Informes de errores | Hasta 90 días (el plazo de Sentry: 30 días en su plan gratuito, 90 en su plan Team). |
| Analítica del sitio web (Google Analytics) | Datos de cada visita, 2 meses en Google (Google solo conserva más tiempo informes agregados); las cookies, hasta 13 meses (400 días) desde tu última visita, y se borran cuando las rechazas o en tu primera visita después de que caduque tu consentimiento (1 año); tu elección, 1 año en tu navegador |
| Mensajes de soporte | Hasta 2 años después de que termine la conversación, salvo que haga falta conservarlos más tiempo por una reclamación. |

Los miembros añadidos a una cuenta se eliminan con ella. Un miembro que se va o al que
se quita pierde su acceso, que se elimina; lo que hizo en la cuenta sigue siendo del titular,
porque forma parte de los registros de su actividad: las horas que registró, sus sesiones
Pomodoro terminadas, el texto de sus notas de voz y las tareas y demás contenido que creó.

## 4. Quién más recibe datos

Usamos estos proveedores (encargados del tratamiento) con contratos según el art. 28
del RGPD. Solo pueden usar los datos para prestarnos su servicio.

| Proveedor | Función | Dónde |
|---|---|---|
| **Cloudflare, Inc.** | Alojamiento, base de datos y copias, seguridad de red, comprobación antibots (Turnstile) | Base de datos y copias almacenadas en la UE (jurisdicción de la UE). Las peticiones se atienden desde la red mundial de Cloudflare. Empresa estadounidense: Marco de Privacidad de Datos UE-EE. UU. y cláusulas contractuales tipo. |
| **Google Ireland Ltd / Google LLC** (Google Analytics) | Analítica de naykit.com, solo con tu consentimiento | Google LLC es una empresa estadounidense: Marco de Privacidad de Datos y cláusulas contractuales tipo (condiciones de tratamiento de datos de Google). |
| **Zoho Corporation B.V.** (Zoho Mail) | Nuestro buzón: aquí llegan y se guardan los correos a nuestras direcciones @naykit.com y los mensajes del formulario de contacto | Centro de datos de Zoho en la UE (zoho.eu). El contrato de tratamiento de datos de Zoho incluye las cláusulas contractuales tipo de la UE (RGPD, art. 46.2.c) para cualquier acceso remoto de soporte o mantenimiento de Zoho Corporation Pvt. Ltd. (India). |
| **Functional Software, Inc. (Sentry)** | Informes de errores (sin datos de cuenta ni detalles del dispositivo; los de tu navegador llegan a Sentry a través de nuestro servidor, así que Sentry no ve tu dirección IP, ver arriba) | Almacenados en Alemania (región de la UE). Empresa estadounidense: Marco de Privacidad de Datos y cláusulas contractuales tipo. |
| **Scaleway SAS** | Envío de correos del servicio y entrega en nuestro buzón de los mensajes del formulario de contacto: dirección del destinatario, asunto y texto. El contenido se borra tras la entrega; los registros de entrega (destinatario, asunto, estado, hora) se conservan mientras nuestro dominio de envío esté activo | Francia (UE). Sin transferencias fuera de la UE. |

**Transferencias fuera de la UE.** Cuando un proveedor de la tabla está en Estados
Unidos, la transferencia se basa en la decisión de adecuación de la Comisión Europea
sobre el Marco de Privacidad de Datos UE-EE. UU. (RGPD, art. 45) para las empresas
certificadas (puedes comprobar una empresa en la
[lista del Marco de Privacidad de Datos](https://www.dataprivacyframework.gov/list)) y
en las cláusulas contractuales tipo de la Comisión (RGPD, art. 46.2.c,
[Decisión (UE) 2021/914](https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj))
incluidas en las condiciones de tratamiento de datos de cada proveedor. Escríbenos si
quieres una copia de las cláusulas aplicables.

**La comprobación antibots de Cloudflare.** En Turnstile, Cloudflare usa además las
señales de la comprobación (dirección IP, huella TLS, agente de usuario, el sitio en el
que se ejecuta) como responsable independiente para mejorar su detección de bots, según
su [anexo de privacidad de Turnstile](https://www.cloudflare.com/turnstile-privacy-policy/).

**Datos que decides enviar a otros servicios:**

- **Anthropic (Claude).** Si el titular de la cuenta ha guardado una clave de API de
  Anthropic y decides organizar una nota de voz, el texto de la nota y un resumen del tablero para el que la
  organizas (nombres del tablero y de las columnas, identificadores y títulos de las
  tareas, el comienzo de cada descripción y los enlaces entre esas tareas) se envían a
  Anthropic PBC (EE. UU.) con esa clave y según el contrato del titular con Anthropic, para
  que sugiera dónde encaja la nota. En una cuenta compartida, la clave del titular se usa
  también para las notas de los miembros. No enviamos nada a Anthropic salvo que el titular haya
  guardado una clave y alguien decida organizar una nota.
- **Los asistentes y herramientas de IA que conectas** (por ejemplo Claude, ChatGPT o
  Cursor mediante MCP o una clave de API) reciben los datos que les permites leer, con los
  permisos que concedes. Esos servicios los gestionan sus proveedores, según sus
  condiciones.
- **Google, si eliges «Continue with Google».** Inicias sesión en la propia página de
  Google; Google (Google Ireland Limited para los usuarios del EEE) trata ese inicio de
  sesión como responsable independiente según su propia política de privacidad, y solo nos
  comunica el identificador de tu cuenta de Google y tu dirección de correo confirmada.
  Nuestro uso de esos datos sigue la Google API Services User Data Policy, incluidos sus
  requisitos de uso limitado (Limited Use).
- **La entrada por voz** usa el reconocimiento de voz de tu navegador o dispositivo.
  Según el navegador, el audio puede tratarlo su fabricante (por ejemplo, Google en el
  caso de Chrome); a nosotros nunca nos llega el audio, solo el texto que guardas.

Solo comunicamos datos a las autoridades cuando la ley lo exige. Nunca vendemos datos
personales.

## 5. Seguridad

Los datos viajan cifrados (HTTPS). Las contraseñas se guardan como hash; las claves de
API y los tokens, también como hash; las claves de Anthropic guardadas están cifradas.
Los datos de cada cuenta están aislados de los de otras cuentas y ese aislamiento se
comprueba con pruebas automáticas. Las cuentas de administración usan autenticación en
dos pasos. Si una brecha afecta a tus datos y es probable que te ponga en riesgo, te lo
comunicaremos a ti y a la Agencia Española de Protección de Datos como exige la ley.

## 6. Tus derechos

En cualquier momento puedes:

- **Acceder a tus datos y llevártelos (portabilidad):** Settings → Your data → Download
  (una exportación completa en JSON), o escribiéndonos.
- **Rectificarlos:** en la aplicación, o escribiéndonos.
- **Suprimirlos:** Settings → Your data → Delete account (inmediato), o escribiéndonos.
- **Limitar** el tratamiento en los casos que prevé el art. 18 del RGPD (por ejemplo,
  mientras comprobamos una rectificación que has pedido).
- **Retirar el consentimiento** cuando el tratamiento se base en él (correos de primeros
  pasos: Settings → Notifications o el enlace del correo; cookies de analítica: «Cookie
  settings» en la página de inicio), sin que afecte a lo hecho antes.

**Derecho de oposición.** Puedes oponerte en cualquier momento, por motivos relacionados
con tu situación, al tratamiento basado en nuestro interés legítimo (registros de
seguridad, informes de errores, responder mensajes); en ese caso dejamos de hacerlo, salvo
que tengamos motivos legítimos imperiosos o necesitemos los datos para una reclamación
legal.

Escribe a [privacy@naykit.com](mailto:privacy@naykit.com) desde el correo de tu cuenta.
Respondemos en un mes; si la solicitud es compleja podemos tardar hasta dos meses más y te
diremos el motivo dentro del primer mes. Si crees que no hemos tratado bien tus datos,
puedes reclamar ante la **Agencia Española de Protección de Datos** (www.aepd.es) o ante la
autoridad del país de la UE en el que vives.

Los miembros y observadores de una cuenta pueden exportar y eliminar su propio acceso; el
contenido de la cuenta pertenece a su titular.

## 7. Edad

Naykit es solo para personas de 18 años o más, sobre todo para uso profesional; confirmas
tu edad al aceptar las Condiciones. No aceptamos a sabiendas usuarios menores de 18 años. Si
crees que alguien menor de 18 años tiene una cuenta, escribe a
[privacy@naykit.com](mailto:privacy@naykit.com) y la eliminaremos.

## 8. Cambios

Si esta política cambia de forma importante, te avisaremos en la aplicación o por correo
electrónico antes de que el cambio se aplique, y te mostraremos la nueva versión la próxima
vez que inicies sesión.
