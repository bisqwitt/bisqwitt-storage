# Bisqwitt Storage

Privater Cloud-Speicher für bisqwitt.dev. Diese App ist separat deploybar und verwendet die zentrale Lobby-Anmeldung (SSO mit einem eigenen Client-Secret). Sie besitzt keinen eigenen Zugangscode.

## Funktionen

- Ordner, Dateiliste, Suche im aktuellen Ordner, Upload mehrerer Dateien mit Fortschritt/Abbruch, Drag-and-drop.
- Direktübertragung zwischen Browser und privatem S3-kompatiblem Bucket. Die API stellt nur kurzlebige, auf eine Datei und deren Grösse begrenzte Upload-Signaturen (5 Minuten) sowie Download-/Vorschaulinks (60 Sekunden) aus.
- Rasterbildvorschau, Downloads, Löschen, Speichernutzung und geschätzte monatliche Bucket-Kosten.
- Standardlimit 1 GiB pro Datei. Gesamtspeichermenge wächst dynamisch; Railway berechnet belegten Speicher (0.015 USD/GB-Monat, weitere Plattformkosten nicht enthalten).

## Deployment

Die vorgesehenen Origins sind https://storage.bisqwitt.dev und https://bisqwitt.dev. Für den Standalone-Betrieb einen Railway-Service aus diesem Repo erstellen, eine Replica konfigurieren und die Domain storage.bisqwitt.dev verbinden. Die Lobby muss den dedizierten SSO-Client `storage` mit Callback `https://storage.bisqwitt.dev/sso/callback` unterstützen.

| Variable | Wert |
| --- | --- |
| BISQWITT_STORAGE_SSO_SECRET | Eigener zufälliger 64-stelliger Hex-Schlüssel; identisch im Lobby-Service, nicht im Git |
| BISQWITT_STORAGE_ENABLED | 1 |
| BISQWITT_STORAGE_ENDPOINT | Referenz auf ENDPOINT des privaten Buckets |
| BISQWITT_STORAGE_BUCKET | Referenz auf BUCKET |
| BISQWITT_STORAGE_REGION | Referenz auf REGION |
| BISQWITT_STORAGE_ACCESS_KEY_ID | Referenz auf ACCESS_KEY_ID |
| BISQWITT_STORAGE_SECRET_ACCESS_KEY | Referenz auf SECRET_ACCESS_KEY |
| BISQWITT_STORAGE_MAX_MIB | 1024 (konfigurierbar bis 4096) |
| BISQWITT_STORAGE_MANAGE_CORS | 1 (ergänzt beim ersten Upload CORS für die exakte Storage-Origin; bewahrt andere Regeln) |

Keine Secrets im Git ablegen, Bucket nicht öffentlich machen. Bei Path-Style-Buckets zusätzlich BISQWITT_STORAGE_PATH_STYLE=1 setzen. Kein Volume notwendig.

## Tests

`npm ci`, dann `npm test`. Die Unit-Tests simulieren den privaten Bucket und die zentrale SSO-Anmeldung. Zusätzlich prüfen sie echte AWS-SDK-Signaturen offline. Mit konfigurierten Bucket-Variablen kann `node checks/storage-live.mjs` einen echten Testupload durchführen. Das Skript benutzt ausschliesslich einen zufällig benannten temporären Testordner und räumt diesen anschliessend auf.

## Grenzen

Ordner müssen vor Löschung leer sein; Dateien werden endgültig gelöscht. Keine integrierte Wiederherstellung/Versionierung, Backup-Synchronisierung, Malwareprüfung oder Ende-zu-Ende-Verschlüsselung. Nur Rasterbilder erhalten eine Inline-Vorschau. Für sehr sensible Dateien empfiehlt sich lokale Verschlüsselung vor Upload; wichtige Dateien separat sichern. Gleichnamige Uploads werden nicht überschrieben. Die Liste pro Ordner ist auf maximal zwölf S3-Listenseiten begrenzt.

## Mise recipe sync

Optional native API at `https://storage.bisqwitt.dev/api/mise/sync`. No new service or bucket needed.
Set `MISE_SYNC_TOKEN` to a private randomly generated 64-character lowercase hex string (e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) in the existing Storage service. Enter the same key in Mise on each device. Never commit the token.

The API is disabled without the variable and requires its own Bearer token, not the storage SSO secret. It stores one private cookbook JSON snapshot (up to 32 MiB including photos) under `mise-sync/v1/`, outside the ordinary Drive namespace. GET supports If-None-Match; POST requires an explicit revision (null for first creation). S3 conditional writes reject stale revisions with HTTP 409. The app merges changes by recipe ID; on simultaneous edits it preserves a second copy. This is synchronization, not a historical backup.

Activity reporting: the internal read-only endpoint `/internal/mise/overview` requires the Storage SSO secret (not the native sync token). An independent private S3 journal keeps up to 200 authenticated requests and 100 identified installations; no recipe contents, IPs or credential values are logged. The journal assumes a single Storage replica and is best-effort; logging failures do not block sync. Old app versions are shown as unidentified. The Hub reads journal and snapshot metadata only.

## Private iOS build distribution

The optional server-only API at /internal/mac-build/ uses a dedicated
MAC_DEPLOY_STORAGE_TOKEN (64 lowercase hex characters, identical on Codex Hub
and Storage). It signs an exact-object, exact-size upload for the existing
private bucket, verifies the uploaded byte count, and signs a 15-minute GET.
Artifacts are isolated under mac-builds/v1/ and do not appear in Drive.
The bucket must not be made public. Builds consume bucket storage; there is
no automatic retention or cleanup in this version.
