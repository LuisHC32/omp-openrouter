# omp-openrouter

Extensión para **Oh My Pi (`omp`)** que agrega el comando `/openrouter` y, al elegir un modelo de OpenRouter, un segundo selector de proveedor. Cambia el modelo activo de la sesión y fija el endpoint que lo sirve. Equivale a elegir `openrouter/<modelo>@<proveedor>`.

Funciona en la terminal de omp y en **Tern**: el comando, el selector de proveedor y las notificaciones usan la interfaz de omp, que Tern también muestra.

No instala dependencias en runtime. Solo usa la API de extensiones de omp y consulta la API pública de OpenRouter para validar el proveedor.

## Instalación

### Desde Git

```sh
omp plugin install github:LuisHC32/omp-openrouter
```

El equivalente clonando el repositorio:

```sh
git clone https://github.com/LuisHC32/omp-openrouter.git
cd omp-openrouter
omp plugin install .
```

Reinicia `omp` después de instalar. Un `omp` que ya estaba abierto no carga la extensión nueva hasta ese reinicio.

### Desde npm (si se publica)

```sh
omp plugin install omp-openrouter
```

### Solo esta sesión

Desde la raíz del repo, sin dejarla instalada:

```sh
omp --extension ./src/index.ts
```

### Gestión

```sh
omp plugin list
omp plugin disable omp-openrouter
omp plugin enable omp-openrouter
omp plugin uninstall omp-openrouter
```

## Uso

```text
/openrouter deepseek/deepseek-v4.1-flash-1017 pearl-research/fp8
/openrouter deepseek/deepseek-v4.1-flash-1017
/openrouter deepseek/deepseek-v4.1-flash-1017 auto
/openrouter deepseek/deepseek-v4.1-flash-1017@pearl-research/fp8
/openrouter @deepinfra/fp8
/openrouter
```

Si eliges un modelo de OpenRouter en el selector de modelos, se abre otro selector con **Auto** y los endpoints de ese modelo. Esc deja el routing automático. Los modelos que no son de OpenRouter no abren ese paso. En la búsqueda se puede pegar el tag del proveedor.

- `/openrouter <modelo> <proveedor>`: usa ese modelo y solo ese proveedor. Si el proveedor cae, la petición falla y no pasa a otro.
- `/openrouter <modelo>` o con `auto`: sin proveedor fijo, OpenRouter elige el endpoint.
- `/openrouter @<proveedor>`: cambia solo el proveedor del modelo actual, si es de OpenRouter.
- `/openrouter`: si el modelo actual es de OpenRouter, abre el selector de proveedor. Si no, muestra el modelo actual y cómo usar el comando.

El proveedor es el `tag` del endpoint en OpenRouter (por ejemplo `pearl-research/fp8`, `deepinfra/fp8`). También se acepta el nombre base (`deepinfra`). El comando lo valida contra `https://openrouter.ai/api/v1/models/<modelo>/endpoints`. Si no existe, muestra los parecidos o la lista completa. Si no hay red, avisa y sigue sin validar.

Al terminar muestra una confirmación, por ejemplo:

```text
Listo: openrouter/deepseek/deepseek-v4.1-flash-1017@pearl-research/fp8 (Pearl Research, fp8, 1M ctx, $0.05 / $0.30 por M)
Solo se usa ese proveedor; si cae, la petición falla (no pasa a otro).
```

El autocompletado sugiere modelos de OpenRouter y, tras escribir el modelo, sus proveedores. Los proveedores aparecen en la tecla siguiente, porque se descargan en segundo plano.

## Límites

- El cambio vale solo para la sesión actual y no escribe `config.yml`. Para fijarlo siempre, usa `modelRoles` con `@` en `~/.omp/agent/config.yml`.
- omp no avisa a las extensiones cuando cambia el modelo. El segundo selector aparece un instante después, y solo en la sesión principal con interfaz.
- Si omp no conoce el modelo en su lista de OpenRouter, el comando da error. Prueba `omp models refresh` y repite.
- El id se valida tal cual, sufijo incluido (`:free`, `:nitro`). Si esa consulta no trae proveedores, se usa el modelo base.
- Necesita una API key de OpenRouter configurada (`OPENROUTER_API_KEY` o `/login`).
