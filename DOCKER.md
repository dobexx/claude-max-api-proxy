# Docker & EasyPanel Deployment

Dieser Fork erweitert das Original um drei Dinge:

1. **Dockerfile** – Multi-Stage-Build inkl. Claude Code CLI, Non-Root-User, Healthcheck
2. **API-Key-Authentifizierung** – OpenAI-kompatibel via `Authorization: Bearer <key>`
3. **`.env`-Unterstützung** – Konfiguration über Umgebungsvariablen oder `.env`-Datei
4. **Bild-Support (Vision)** – `image_url`-Blöcke (Base64-Data-URLs wie von OpenWebUI, oder http(s)-URLs) werden als Temp-Dateien bereitgestellt; Claude liest sie über sein Read-Tool. Automatisches Aufräumen nach jedem Request, Limit 20 MB pro Bild
5. **Reasoning Effort** – `reasoning_effort` oder `effort` im Request (`low`/`medium`/`high`/`xhigh`/`max`) wird als `--effort`-Flag an die CLI durchgereicht
6. **Cache-Metriken** – Claude Code cached Prompts automatisch; der Proxy reichert `usage` um `cache_read_input_tokens`/`cache_creation_input_tokens` an, damit Einsparungen sichtbar sind

Damit lässt sich der Proxy direkt aus diesem Repo auf EasyPanel (oder jedem anderen Docker-Host) betreiben.

## Konfiguration

| Variable | Default | Beschreibung |
|---|---|---|
| `PROXY_API_KEY` | *(generiert)* | API-Key, den Clients als Bearer-Token mitschicken müssen. Ohne Konfiguration wird beim Start ein zufälliger Key generiert und **einmalig ins Log geschrieben**. `off` deaktiviert Auth (nur lokal!). |
| `PROXY_ADMIN_KEY` | *(fällt auf `PROXY_API_KEY` zurück)* | Key für die Admin-Endpunkte `/admin/*` (Re-Login-Flow). **Empfehlung: separaten, starken Key setzen**, damit normale API-Nutzer keinen Relogin auslösen können. Weder Admin- noch API-Key gesetzt → Admin-Endpunkte gesperrt (403). |
| `PORT` | `3456` | Port des HTTP-Servers |
| `HOST` | `127.0.0.1` lokal / `0.0.0.0` im Docker-Image | Bind-Adresse |
| `DEBUG` | – | `1` aktiviert Request-Logging (Methode + Pfad, **ohne** Inhalte) |
| `DEBUG_BODY` | – | `1` schreibt zusätzlich die ersten 200 Zeichen jedes Request-Bodys ins Log. **Enthält Chat-Inhalte** – nur kurzzeitig zur Fehlersuche setzen. |
| `TOOL_MODE` | `mcp` | Wie Client-Tools (OpenAI `tools`) an Claude gehen. `mcp`: nativ über eine interne MCP-Bridge – Text und `tool_calls` werden live gestreamt. `prompt`: alter Modus (Tools im Prompt beschrieben, `<tool_call>`-Text wird ausgewertet, Antwort wird gepuffert). |
| `TOOL_RESULT_TIMEOUT_MS` | `600000` (10 min) | Wie lange ein Lauf nach `finish_reason: tool_calls` auf die Tool-Ergebnisse des Clients wartet. Danach wird der CLI-Prozess beendet; späte Ergebnisse starten einen neuen Lauf mit dem vollständigen Verlauf. |
| `TOOL_RUN_MAX_MS` | `3600000` (60 min) | Harte Obergrenze für einen CLI-Prozess über alle seine Tool-Runden hinweg. |
| `THINKING_DISPLAY` | `summarized` | Wie Claudes Denkprozess zurückkommt. `summarized`: kurze Zusammenfassungen, gestreamt als `reasoning` (OpenWebUI zeigt sie als aufklappbaren Denk-Block). `omitted`: kein Denk-Text (Standard der CLI im Abo). `off`: Flag gar nicht setzen. Kennt die installierte CLI das Flag nicht, wird es automatisch weggelassen. |
| `CLI_LEAN` | `on` | Schlanker Modus: Die CLI arbeitet wie ein direkter API-Aufruf. **Keine eingebauten Werkzeuge** (Bash, Read, Edit, WebSearch …), **kein Systemprompt von Claude Code** (der Systemprompt des Clients ersetzt ihn; ohne Client-Prompt gibt es keinen) und keine Settings-Dateien. Client-Tools laufen weiter über die MCP-Bridge. Spart rund 22.000 Prompt-Token bei Anfragen ohne Client-Tools (z. B. Titel und Tags von OpenWebUI). Bei `on` wirkt `SYSTEM_PROMPT_MODE` nur noch als `wrap`, `OPENCLAW_TOOL_MAPPING` entfällt. `off`: bisheriges Agent-Verhalten (z. B. für OpenClaw). |
| `SYSTEM_PROMPT_MODE` | `append` | Wie der Systemprompt des Clients (OpenAI `system`-Nachrichten, z. B. aus OpenWebUI) bei Claude ankommt. `append`: wird an den Systemprompt von Claude Code **angehängt** – echte System-Ebene, Claude-Code-Verhalten (Tools, Skills) bleibt. `replace`: **ersetzt** den Systemprompt von Claude Code komplett – volle Kontrolle über Ton und Rolle, aber die Tool- und Skill-Anleitungen von Claude Code fallen weg. `wrap`: alter Modus – Systemprompt wird als `<system>`-Block in die Nutzernachricht gesetzt. Der Prompt wird über eine temporäre Datei (0600) übergeben und danach gelöscht. |
| `OPENCLAW_TOOL_MAPPING` | `on` | Hängt eine Zuordnung von OpenClaw-Tool-Namen (`exec`, `memory_search`, …) an den Systemprompt, wenn der Client keine eigenen Tools schickt. Nur für OpenClaw sinnvoll – **für OpenWebUI `off` setzen**. |
| `ALLOW_EXTERNAL_MCP` | `off` | Ob die CLI MCP-Server außerhalb der proxy-eigenen Tool-Bridge laden darf – insbesondere die **claude.ai-Connectors des angemeldeten Accounts** (z. B. Microsoft 365, Claude Docs). Standard `off`: blockiert per `--strict-mcp-config` **und** `ENABLE_CLAUDEAI_MCP_SERVERS=false`. Weil der Proxy ohne Rechte-Abfrage läuft (`--dangerously-skip-permissions`), könnte das Modell sonst z. B. Mails senden oder Dateien löschen. `on` nur setzen, wenn du das bewusst willst. |
| `CLAUDE_MEMORY` | `off` | Das eigene Datei-Gedächtnis von Claude Code (`/data/.claude/projects/<cwd>/memory/`). Der Proxy bedient alle Chats aus demselben Arbeitsverzeichnis – dieses Gedächtnis wäre also **für alle Chats und Nutzer gemeinsam**. Standard `off` (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`): keine Memory-Anleitung im Systemprompt, gespeicherte Erinnerungen werden nicht geladen. OpenWebUI bringt ein eigenes Memory mit. |

`/health` bleibt immer öffentlich (für Uptime-Checks und den Docker-Healthcheck).

> **Hinweis zu `SYSTEM_PROMPT_MODE` und laufenden Chats:** Claude Code merkt sich den Systemprompt beim ersten Request einer Session und verwendet ihn bei Folge-Turns (`--resume`) unverändert weiter. Änderst du den Systemprompt in OpenWebUI mitten in einem Chat, greift die Änderung erst in einem **neuen Chat**.

## Client-Tools (Function Calling)

Schickt ein Client `tools` mit (z. B. OpenWebUI mit nativem Function Calling), stellt der Proxy diese Tools der Claude CLI als **MCP-Server** bereit (`TOOL_MODE=mcp`, Default):

1. Claude streamt Text und Tool-Aufrufe **live**. Der Proxy gibt sie als `content`- bzw. `tool_calls`-Chunks weiter und beendet die Antwort mit `finish_reason: "tool_calls"`.
2. Der CLI-Prozess bleibt geparkt, während der Client die Tools ausführt.
3. Die Folgeanfrage mit den `role: "tool"`-Ergebnissen wird über die `tool_call_id` dem geparkten Prozess zugeordnet. Claude macht im **selben Prozess** weiter und streamt in die neue Antwort.

Sicherheit: Die eingebauten Tools der CLI (Bash, Read, …) sind in diesem Modus abgeschaltet. Die MCP-Bridge lauscht nur auf `127.0.0.1` (zufälliger Port), jeder Lauf hat einen eigenen Endpunkt mit zufälligem Token.

Einschränkungen: Geparkte Läufe leben im Speicher des Proxys – bei einem Neustart oder Timeout greift der Rückfall: Der Verlauf wird als Text neu eingespielt.

## Bilder

Bilder aus `image_url`-Blöcken (Data-URLs oder http(s)-URLs) gehen als **Bild-Blöcke direkt** an Claude (`--input-format stream-json`), ohne Temp-Dateien und ohne Read-Tool. Das funktioniert deshalb auch zusammen mit Client-Tools.

- Unterstützt: PNG, JPEG, GIF, WebP (der Typ wird aus den Bytes erkannt, nicht aus der MIME-Angabe des Clients)
- Pro Bild max. 20 MB. Nicht unterstützte Formate (z. B. HEIC) oder zu große Bilder werden übersprungen, Claude bekommt dann einen Hinweis und kann das dem Nutzer sagen.

## EasyPanel-Setup

1. **Neuer Dienst** → Typ „App" → Quelle: **GitHub-Repository** → dieses Repo auswählen. EasyPanel erkennt das Dockerfile automatisch (Build-Typ „Dockerfile").
2. **Environment-Variablen** setzen:
   - `PROXY_API_KEY` – dein geheimer API-Key (z. B. `openssl rand -hex 32`)
   - `PROXY_ADMIN_KEY` – separater Key für `/admin/*` (Re-Login). Ebenfalls stark wählen; ohne ihn gilt `PROXY_API_KEY` auch für Admin-Endpunkte
   - `HOST=0.0.0.0` und `PORT=3456` sind im Image bereits voreingestellt
3. **Volume anlegen (Pflicht!):** Mount-Pfad **`/data`** – dort liegen die Claude-Credentials (`/data/.claude`). Das ist der **einzige** Pfad, der persistent sein muss; Tokens werden bei jeder Nutzung automatisch erneuert und dorthin zurückgeschrieben. **Ohne Volume ist die Anmeldung nach jedem Redeploy/Neustart weg.**
4. **Erst-Anmeldung:** Einfach den Dienst starten und einmal den Re-Login-Flow durchlaufen (siehe unten) – kein manuelles Kopieren von Credentials nötig.
5. **Domain** auf den Dienst zeigen, Port **3456** – SSL übernimmt EasyPanel.
6. **Einmalig einloggen:** Beim ersten Start ist das Volume leer – Chat-Requests beantwortet der Proxy dann mit einer Anleitung statt einer Fehlermeldung. Einmal den Re-Login-Flow durchlaufen (siehe nächster Abschnitt), danach funktioniert alles dauerhaft – auch über Neustarts und Redeploys hinweg.

> ⚠️ **Auto-Deploy:** Ist der Dienst mit dem GitHub-Repo verbunden, löst **jeder Push auf `main` automatisch einen Build und Redeploy** aus. Laufende Chats brechen dabei ab. Deshalb nur getesteten Code auf `main` pushen und Zwischenstände auf Feature-Branches halten. Welcher Stand läuft, zeigt die Umgebungsvariable `GIT_SHA` im Container.

## Testen

```bash
# Health (kein Key nötig)
curl https://deine-domain/health

# Modelle (Key nötig)
curl https://deine-domain/v1/models \
  -H "Authorization: Bearer <PROXY_API_KEY>"

# Chat Completion
curl -X POST https://deine-domain/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <PROXY_API_KEY>" \
  -d '{"model": "claude-sonnet-4", "messages": [{"role": "user", "content": "Hello!"}]}'

# Mit Reasoning Effort + Bild
curl -X POST https://deine-domain/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <PROXY_API_KEY>" \
  -d '{
    "model": "claude-opus-5",
    "reasoning_effort": "high",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "Was steht in diesem Dokument?"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
      ]
    }]
  }'
```

**Modelle:** `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-opus-5`, `claude-sonnet-5`, `claude-opus-4(-6)`, `claude-sonnet-4(-5/-6)`, `claude-haiku-4(-5)` sowie die Aliase `opus`/`sonnet`/`haiku`. Intern mappen alle auf die CLI-Familie – die konkrete Version bestimmt die installierte CLI (immer aktuell halten: `claude update`).

**Hinweis Bilder:** Der Umweg über Temp-Dateien kostet einen zusätzlichen Tool-Call (Read). Kurze Bild-Fragen funktionieren gut; bei sehr vielen Bildern pro Konversation steigt der Token-Verbrauch entsprechend.

In OpenWebUI, Continue.dev o. ä. als OpenAI-Endpoint eintragen:
- **Base URL:** `https://deine-domain/v1`
- **API Key:** dein `PROXY_API_KEY`

## Docker Compose (alternativ zu EasyPanel)

```yaml
services:
  claude-max-proxy:
    build: .
    ports:
      - "3456:3456"
    environment:
      PROXY_API_KEY: ${PROXY_API_KEY}
    volumes:
      - claude-auth:/data
    restart: unless-stopped

volumes:
  claude-auth:
```

## Re-Login ohne Container-Zugriff

Läuft die Anmeldung ab (oder beim ersten Start), bekommst du im Chat eine entsprechende Nachricht. Die Neuanmeldung läuft komplett über die Admin-API – der Login-Prozess (`claude auth login`) startet **im Container**, du klickst nur im Browser:

```bash
# 1. Login-Flow starten - Antwort enthält die OAuth-URL
curl -X POST https://deine-domain/admin/relogin/start \
  -H "Authorization: Bearer <PROXY_ADMIN_KEY>"

# 2. URL im Browser öffnen, autorisieren, Code kopieren

# 3. Code zurückschicken - CLI schreibt frische Tokens ins Volume
curl -X POST https://deine-domain/admin/relogin/complete \
  -H "Authorization: Bearer <PROXY_ADMIN_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"code": "dein-code-aus-dem-browser"}'

# Zwischendurch Status prüfen
curl https://deine-domain/admin/relogin/status \
  -H "Authorization: Bearer <PROXY_ADMIN_KEY>"
```

Der Flow läuft nach 10 Minuten ab (Sicherheits-Timeout). Die Admin-Endpunkte verlangen `PROXY_ADMIN_KEY` – ist der nicht gesetzt, gilt `PROXY_API_KEY`. **Empfehlung:** einen separaten, stärkeren Admin-Key setzen, damit normale API-Nutzer keinen Relogin auslösen können.

## Mehrere Accounts (Verteilung)

Mehrere Claude-Abos hinter einem Proxy. Jeder Account hat ein eigenes CLI-Konfigurationsverzeichnis mit eigenem Login; der Proxy wählt pro Anfrage, welches die CLI bekommt (`CLAUDE_CONFIG_DIR`). Kein Kopieren von Tokens, kein Neustart.

| Variable | Default | Bedeutung |
|---|---|---|
| `ACCOUNTS` | – (aus) | z. B. `loupz=/data/.claude,jungherz` – Name oder `name=verzeichnis`; ohne Verzeichnis `$ACCOUNTS_DIR/<name>` |
| `ACCOUNTS_DIR` | `/data/accounts` | Basisverzeichnis, enthält auch `affinity.json` (Chat-Zuordnung, nur Hashes) |
| `ACCOUNT_SWITCH_AT` | `85` | Prozent Auslastung, ab der aktive Chats umziehen |
| `ACCOUNT_STICKY_MINUTES` | `60` | So lange bleibt ein Chat auf seinem Account (Lebensdauer des Prompt-Caches) |
| `ACCOUNT_POLL_MINUTES` | `10` | Abfrage der Auslastung per `claude /usage` (kostet keine Tokens), `0` = aus |
| `ACCOUNT_BLOCK_SECONDS` | `60` | Pause für einen Account, wenn Anthropic/Cloudflare Anfragen abweist (Störung, HTML-Seite statt API-Antwort) |
| `ACCOUNT_AUTH_RECHECK_SECONDS` | `60` | So oft wird ein Account mit ungültigem Login erneut geprüft (`/usage`, keine Tokens), `0` = nur beim regulären Poll |

**Verteilung:**
- Ein Chat wird über einen Fingerabdruck seiner ersten Nachricht wiedererkannt (oder über `user`, falls der Client es sendet).
- **Neue Chats** und Chats mit **kaltem Cache** (länger als `ACCOUNT_STICKY_MINUTES` ohne Nachricht) gehen an den Account mit der geringsten Auslastung (maßgeblich: Woche bzw. Sitzung, nicht modellspezifische Fenster).
- **Aktive Chats** bleiben auf ihrem Account, damit der Prompt-Cache warm bleibt – außer der Account erreicht `ACCOUNT_SWITCH_AT` und ein anderer liegt darunter.
- **Limit erreicht, nur noch bezahlte Zusatznutzung oder Login abgelaufen:** Die Anfrage läuft automatisch auf dem nächsten Account, solange das Modell noch nichts geantwortet hat. Der Account wird bis zum Reset übersprungen.
- **Störung bei Anthropic** (z. B. `Failed to authenticate. API Error: 403 Attention Required! | Cloudflare`): Das ist kein Login-Problem. Der Account pausiert nur `ACCOUNT_BLOCK_SECONDS` (Status `blocked`) und wird danach automatisch wieder versucht, die Anfrage läuft vorher auf dem nächsten Account. Trifft es alle Accounts, bekommt der Client HTTP 503 mit dem Hinweis auf die Störung statt der Relogin-Anleitung.
- **Login ungültig** (Status `auth_failed`): Der Proxy prüft den Account jede Minute erneut und nimmt ihn von selbst wieder auf, sobald `/usage` wieder Zahlen liefert. Ein wirklich abgelaufener Login bleibt bis zur Neuanmeldung gesperrt.
- Sind alle Accounts am Limit, antwortet der, dessen Reset am nächsten liegt (mit der Limit-Meldung der CLI).

**Einrichten:**
```bash
# 1. In EasyPanel: ACCOUNTS=loupz=/data/.claude,jungherz  (bestehender Login wird zu "loupz")
# 2. Weiteren Account anmelden
curl -X POST "https://deine-domain/admin/relogin/start?account=jungherz" -H "Authorization: Bearer <PROXY_ADMIN_KEY>"
curl -X POST https://deine-domain/admin/relogin/complete -H "Authorization: Bearer <PROXY_ADMIN_KEY>" \
  -H "Content-Type: application/json" -d '{"code": "..."}'
# 3. Übersicht
curl https://deine-domain/admin/accounts -H "Authorization: Bearer <PROXY_ADMIN_KEY>"
curl "https://deine-domain/admin/usage?account=jungherz" -H "Authorization: Bearer <PROXY_ADMIN_KEY>"
```

Im Log steht jede Zuordnung, z. B. `[Accounts] chat 62b08c56 -> jungherz (new chat) | loupz 60 %, jungherz 30 %`. Der Keep-alive-Cron pingt alle Accounts.

### Mounts im Überblick

| Pfad | Typ | Zweck |
|---|---|---|
| `/data` | **Volume (Pflicht)** | Claude-Credentials (`/data/.claude`) – überlebt Neustarts/Redeploys; Tokens erneuern sich hier automatisch |
| alles andere | ephemeral | Image, Code, Temp-Dateien – darf bei jedem Deploy neu entstehen |

**Temp-Dateien:** Systemprompt-Dateien (`cmap-sp-*`) und Tool-Bridge-Konfigurationen (`cmap-mcp-*`, enthalten ein Token pro Lauf) liegen in `/tmp` mit Rechten 0600. Sie werden nach jedem Lauf gelöscht, beim Beenden des Proxys (Redeploy) synchron entfernt und beim Start werden Reste früherer Abstürze aufgeräumt.

## ⚠️ Hinweis zu Kosten & Limits

Seit Juni 2026 trennt Anthropic interaktive Nutzung (Abo-Flatrate) und programmatische Nutzung (separater **Agent-SDK-Credit**: 20 $ Pro / 100 $ Max 5x / 200 $ Max 20x pro Monat, nicht übertragbar). Dieser Proxy nutzt `claude -p` und fällt damit in den Credit-Topf. Ist der aufgebraucht, wird zu API-Preisen weiter abgerechnet – setze in der Anthropic-Konsole ein Ausgaben-Limit.

## API-Accounts (Guthaben über die Messages API)

Neben den Abos (CLI) kann der Proxy Anfragen direkt über die Anthropic Messages API beantworten – z. B. mit dem monatlichen API-Guthaben einer Console-Organisation. Standardmäßig **aus**.

| Variable | Default | Bedeutung |
|---|---|---|
| `API_ACCOUNTS` | – (aus) | z. B. `loupz,jungherz` – Hauptschalter |
| `ANTHROPIC_KEY_<NAME>` | – | API-Key des Accounts (nie `ANTHROPIC_API_KEY` verwenden – den würde die CLI nutzen) |
| `API_WORKSPACE_<NAME>` | – | `wrkspc_…` – nötig, wenn der Key für die ganze Organisation gilt (sonst lehnt die API jede Anfrage ab: „not scoped to a workspace“). Wird als Header `anthropic-workspace-id` gesendet. ID: Console → Settings → Workspaces, Spalte ID. Bei einem Key, der auf einen Workspace beschränkt ist, weglassen. |
| `API_BUDGET_<NAME>` | `200` | Guthaben in USD je Zeitraum |
| `API_PERIOD_<NAME>` | Kalendermonat | `2026-11-13..2026-12-16` (Gewährung..Verfall), danach monatlich fortgeschrieben |
| `API_ROUTING` | `pace` | `pace`: API, solange der Verbrauch unter Budget × verstrichenem Anteil des Zeitraums liegt (früher verfallendes Guthaben zuerst). `api-first:<Prozent>`: API bis zu diesem Anteil des Budgets. `sub-first`: API nur, wenn kein Abo mehr Luft hat. In jedem Modus übernimmt die API, wenn alle Abos über der Schwelle sind. |
| `API_CACHE_TTL` | `1h` | Prompt-Cache-Dauer (`5m` oder `1h`) |
| `API_MAX_TOKENS` | `32000` | max_tokens, wenn der Client keins schickt |
| `ANTHROPIC_API_BASE` | `https://api.anthropic.com` | nur für Tests |

- **Ausweichen:** Leeres Guthaben (402, 429 `enforced_spend_limit_reached`, 400 Spend-Limit) sperrt den Account bis zum Ende des Zeitraums; Rate-Limit, Überlastung, abgelehnter Key oder fehlender Workspace pausieren ihn kurz (kurze Pausen enden auch mit einem Neustart, Guthaben-Sperren nicht). Kommt der Fehler vor der ersten Ausgabe, beantwortet der nächste Account oder das Abo die Anfrage. Lehnt die API eine Anfrage selbst ab (400/404, z. B. ein Tool-Schema), antwortet direkt das Abo – der Account bleibt nutzbar, das Log nennt den Grund.
- **Chat-Bindung:** Ein Chat bleibt `ACCOUNT_STICKY_MINUTES` lang auf seiner Route (API-Account oder Abo), damit der Prompt-Cache greift.
- **Denkblöcke:** OpenWebUI schickt Claudes Denkblöcke nicht zurück. Der Proxy hält sie 60 Minuten im Speicher (nur RAM) und setzt sie bei Tool-Schleifen und Folgefragen wieder ein. `THINKING_DISPLAY` gilt auch hier (`summarized`: Zusammenfassung als `reasoning`).
- **Verbrauchsbuch:** `$ACCOUNTS_DIR/api-ledger.json` – Kosten und Token je Account und Tag, Sperren, Chat-Zuordnung (Hashes). Keine Inhalte, keine Keys.
- **Status:** `GET /admin/accounts` enthält unter `api` Budget, Verbrauch, Soll (`pace_usd`), Zeitraum und Status je API-Account.
