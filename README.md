# BeeDuck

A collaborative cloud editor for game content (dialogue, configuration,
scripts) that a game engine pulls from directly.

This is the first slice of the "Editor and server" milestone: one server with
an embedded SQLite database, live shared editing over Yjs, and a CodeMirror 6
web editor.

## Run it

Needs Node 24 or later.

```sh
npm install
npm run build     # bundles the web app into web/dist
npm run dev       # http://127.0.0.1:4477 with development sign-in
npm test
```

`npm run dev` turns on development sign-in, where anyone who can reach the port
signs in with just a name. `npm start` leaves it off; Google and GitHub sign-in
are not built yet, so nobody can sign in that way for now.

Settings are environment variables: `PORT`, `HOST`, `BEEDUCK_DB` (database
file, default `beeduck.db`), `BEEDUCK_DEV_LOGIN=1`, `BEEDUCK_SECURE_COOKIES=1`
(set behind HTTPS).

## What works

- Projects are private. The owner adds members by login; editing always needs
  an account.
- A project is a folder tree of text files, synced live between everyone who
  has it open, with shared cursors.
- Syntax highlighting from a TextMate grammar (`.dialogue`) and for JSON.
- A new version is recorded two seconds after edits stop, with the logins that
  edited. The History panel shows a file's versions and can restore one.
- Named snapshots tag the project at its current version.
- Export downloads every file as a zip.
- Read tokens for machines. Raw files are served as plain text and need a
  token:

  ```sh
  curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4477/raw/$PROJECT/manifest
  curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4477/raw/$PROJECT/files/dialogue/intro.dialogue
  # add ?snapshot=name or ?version=N for an older state
  ```

- Everything happens in the page: files are created and renamed inline in the
  file list, deleting and restoring offer Undo, and history, snapshots and
  access live in a side panel. No browser pop-up dialogs are used.
- Works at phone width: the file list and side panel slide over the editor.
- Colour themes: Gruvbox (default), Solarized, Catppuccin and Rosé Pine, each
  light and dark, following the system setting unless one is picked.

## Pulling content into a game repo

The command-line tool copies a project into a folder of your game repo. In the
repo:

```sh
alias beeduck="node /path/to/beeduck/cli/beeduck.ts"
beeduck init --server http://127.0.0.1:4477 --project <project id>
echo "<read token from the Access panel>" > .beeduck-token
beeduck status                 # what changed upstream, what you edited locally
beeduck pull                   # write the files into content/ and update beeduck.lock
beeduck pull --snapshot playtest-1
```

`beeduck.json` (settings) and `beeduck.lock` (the version and checksum of every
pulled file) are meant to be committed; `init` adds `.beeduck-token` to
`.gitignore`. A pull that would overwrite or delete a file you edited locally
changes nothing and exits with code 2; `--force` discards the local edits.

## Loading content in Godot

Copy `godot/addons/beeduck` into your game's `addons/` folder and enable the
plugin; it adds a `BeeDuck` autoload. It reads the same `beeduck.json` and
`.beeduck-token` the command-line tool uses, from the project root.

The plugin also adds a **BeeDuck** panel to the editor's docks. Enter the
server, paste a read token (the project ID is filled in from it), pick the
content source, then **Test connection** and **Save**. The token goes to
`.beeduck-token`, which the panel adds to `.gitignore`; it is never written to
`project.godot` and is not shown again after saving.

```gdscript
# Data files (JSON, CSV) read as properties.
@export var enemies: BeeDuckData            # set path to "data/enemies.json" in the inspector
var items := BeeDuck.open("data/items.csv") # or get one in code

func _process(_delta):
    health_bar.max_value = enemies.slime.health   # always the current value
    damage = items.sword.damage                   # CSV rows are keyed by the first column

func _ready():
    enemies.changed.connect(rebuild)   # only for things derived from the data

# Any file as raw text.
var script_text: String = BeeDuck.get_text("dialogue/intro.dialogue")
```

Content comes from one of three sources:

| Source | What the game loads | How to pick it |
| --- | --- | --- |
| `cloud` | The project's current version, checked every 3 seconds | The default when a token is present |
| `snapshot:<name>` | A named snapshot, fetched once | `-- --beeduck-source=snapshot:playtest-1` |
| `local` | The committed copy that `beeduck pull` wrote | The default without a token; always in exported builds |

The source can also be set with the `BEEDUCK_SOURCE` environment variable or
the `beeduck/source` project setting.

- Data is updated in place, so a value read at the point of use is always
  current and a Dictionary taken once (`var slime = enemies.slime`) keeps up.
- JSON that does not parse is not applied: the game keeps the last good values
  and `BeeDuck.errors` says why.
- Properties have no autocomplete or type checking. Reading a key that does not
  exist is an error in debug builds.
- Dialogue files are available as raw text only. Dialogue Manager numbers its
  lines by position, so swapping text under a running conversation can send it
  to the wrong line; live dialogue waits for a format with stable line IDs.
- If the server cannot be reached, the game keeps the last version it fetched
  (cached under `user://beeduck`) and `BeeDuck.stale` turns true. It does not
  switch to the local copy.
- Only `json`, `csv`, `txt`, `md` and `dialogue` files update live. Engine
  scripts never do. Change the list with `"live": [...]` in `beeduck.json`.
- `addons/beeduck/status_overlay.gd` is a corner label showing the source,
  version and any held files in debug builds.

`godot/` is a demo project: open it, run it, and change a number in
`data/enemies.json` in the web editor.

## Layout

- `server/` — HTTP API, raw file serving, live sync, database (`node:sqlite`).
  Runs as TypeScript directly; there is no server build step.
- `web/` — the browser app, bundled by esbuild.
- `cli/` — the `beeduck` command-line tool, with no dependencies.
- `godot/` — the Godot addon (`addons/beeduck`), a demo scene and a test probe.
- `test/` — server, command-line and Godot tests (`node --test`). The Godot
  tests run only when a `godot` binary is on the PATH.
- `spikes/` — the five quick tests that preceded this code, with results.

## Not built yet

Google and GitHub sign-in (also for the command-line tool, which takes a
token for now), the compile-report API and server-side last-known-good, the
trust prompt for live engine scripts, live dialogue (needs a dialogue format
with stable line IDs),
importing grammars from the UI, Tree-sitter checks in the editor, the CSV grid
view, and a self-hosting package.
