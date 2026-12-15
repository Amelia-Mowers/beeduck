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
signs in with just a name. `npm start` leaves it off and reads settings from a
`.env` file if there is one.

Settings are environment variables: `PORT`, `HOST`, `BEEDUCK_DB` (database
file, default `beeduck.db`), `BEEDUCK_DEV_LOGIN=1`, `BEEDUCK_SECURE_COOKIES=1`
(set behind HTTPS), `BEEDUCK_URL` (the public address, such as
`https://beeduck.app`), and for sign-in `GITHUB_CLIENT_ID`,
`GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Each
provider is offered when both of its values are set; its callback address is
`<public address>/auth/github/callback` or `/auth/google/callback`.

Two protections are on by default:

- **A request limit per address**: 1200 requests a minute of any kind, and 30
  sign-in attempts. `BEEDUCK_RATE_LIMIT` changes the first number; `0` turns
  both off. The Node server counts by the address of the connection, so
  behind a reverse proxy every visitor looks like the proxy: turn the limit
  off there and limit in the proxy.
- **Failure alerts**: set `BEEDUCK_ALERT_WEBHOOK` to a Discord or Slack
  webhook address and a message is posted there when a request fails
  unexpectedly. The same failure is sent once in ten minutes, ten messages an
  hour at most, and the message names the kind of request and the error,
  never what the request carried.

`GET /api/health` answers `{"ok":true}` when the server and its database are
working, for an uptime monitor.

## Two ways to host it

The same server code (`server/core.ts`) runs in two places:

- **Node** (`npm start`): one process and one SQLite file. This is the
  self-hosted form.
- **Cloudflare** (`npm run deploy`): a Worker with one Durable Object that
  holds the database and the live documents (`worker/index.ts`,
  `wrangler.jsonc`). The web app's files are served by Cloudflare itself.
  Secrets are set once with `npx wrangler secret bulk .env`.
  `npm run deploy` deploys the checked-out commit of `main` (it refuses
  anything else), then asks `/api/health` which build is live until it names
  that commit. The Durable Object is set to take new code at once
  (`code_update_strategy` in `wrangler.jsonc`): Cloudflare's default lets a
  busy object keep its old code for up to five minutes, during which the new
  pages would talk to the old server. Open editors reconnect by themselves.

**Recovery.** On Node, back up the database file with
`sqlite3 beeduck.db ".backup 'copy.db'"` (see `/docs/self-hosting`). On
Cloudflare the platform keeps 30 days of the database, and three routes put it
back as it was at any moment in them. They need the `BEEDUCK_ADMIN_KEY` secret
(32 characters or more) as `Authorization: Bearer <key>`; without the secret
set they do not exist.

- `POST /api/admin/bookmark` answers `{ bookmark }` for the database as it is now.
- `POST /api/admin/restore` with `{ "bookmark": … }` or `{ "time": … }`
  (milliseconds or an ISO date) restores it and answers `{ undo }`, a bookmark
  that takes the restore back.
- `POST /api/admin/grant` with `{ "login": …, "admin": true | false }` makes an
  account an admin or takes that away. This is how the first admin is named.
- `POST /api/admin/plan` with `{ "login": …, "plan": "paid" | "free" }` sets
  which limits an account has. There is no billing yet, so an account becomes
  paid here or on the admin page.
- `POST /api/admin/check` with `{ "text": … }` keeps a note in the database, to
  see a restore work; `{ "text": null }` clears the notes.

Some tests need tools on the PATH and are skipped without them: Godot 4 for
the addon's, Chromium for the browser tests (`test/browser.test.ts`, which
work the app in a real headless browser and fail if any page reports an error).
`nix shell github:NixOS/nixpkgs/nixos-unstable#godot_4 nixpkgs#chromium -c npm
run test:all` brings both.

`npm test` runs every test against the Node server. `npm run test:worker`
runs the server, command-line and Godot tests against the Cloudflare build on
a local copy of Cloudflare's runtime. `npm run test:all` does both.

## Limits

With `BEEDUCK_PLANS=1` (set for beeduck.app in `wrangler.jsonc`, off by default
for a server you run yourself) an account is free unless marked paid, and a
free account has these limits (`shared/plans.ts`):

| | Free | Paid |
|---|---|---|
| Projects owned | 5 | 100 |
| Files per project | 100 | 5000 |
| Text per project | 2 MB | 5 MB |
| People who can edit a project, owner included | 3 | 200 |

Viewers are not counted, and projects shared with you do not count as yours. A
project's limits are its owner's. Being over a limit never deletes or hides
anything, and games keep receiving the last recorded version: it only stops
growth. That is also all that happens when a paid account goes back to free:
no new projects, files or editors until it is under the limit, and while a
project is over its size, changes that make it larger are not recorded.

## Paying

With `STRIPE_SECRET_KEY`, `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_YEARLY` and
`STRIPE_WEBHOOK_SECRET` set, an account can pay to get the paid limits. The
account menu has a Plan page, which sends the buyer to Stripe's hosted
checkout with Managed Payments: Stripe is the seller and adds any sales tax
or VAT. This server holds no card details.

- Stripe tells the server of changes at `POST /api/stripe-webhook`
  (`checkout.session.completed` and `customer.subscription.*`). An event is
  believed only with a valid signature, and then only as a reason to ask
  Stripe for the subscription as it stands; the account's plan is set from
  that answer.
- While Stripe is still retrying a failed card the account stays paid. When
  the subscription ends the account is free again and, as with every limit,
  keeps everything it has.
- "Manage subscription" opens Stripe's customer portal. Deleting the account
  cancels the subscription first, and is refused if Stripe cannot be told.
- With a sandbox key (`_test_` in it) only admins see or reach the checkout,
  so a server can be tried end to end without selling anything.

## Admins

An admin is an account that runs the server. Admins get an Accounts page (the
account menu, or `/app#/admin`) listing every account with how it signs in,
when it joined, the day it was last used, how many projects it owns and how
much text they hold, and, on a server that sells a plan, the state of its
subscription. Admins can set each account's plan and make other accounts
admins. A subscriber's plan follows the subscription and cannot be set by
hand.

An admin can also suspend an account that is not an admin, and restore it.
A suspended account is refused everywhere (403) except seeing and cancelling
its subscription and deleting itself. The projects it owns are closed to
their members and to games' read tokens, and still appear in members' lists
as unavailable. Nothing is deleted. A subscription is not cancelled by
suspending. An admin always has the paid limits, and
cannot remove their own admin rights. To everyone else the page and its
routes (`GET /api/accounts`, `PATCH /api/accounts/<login>`) answer 404.

The first admin is named from outside the site: on Cloudflare with the
`grant` route above; on a server of your own, after signing in once, with
`sqlite3 beeduck.db "UPDATE users SET admin = 1 WHERE login = 'you'"`.

## What works

- Anyone can change their user name from the account menu (2 to 30 lowercase
  letters, digits and dashes; three new names in 30 days). A name someone
  leaves stays theirs: nobody else can take it, it still finds them when they
  are added to a project, and history written under it shows their name now.
  A name already taken is refused with the next free one offered.
- Projects are private. The owner adds members by login, each as someone who
  can edit or someone who can only view, and can rename the project. A viewer
  sees every file, the history and the snapshots; the server drops anything
  they send that would change the project. Editing always needs an account.
- Read tokens belong to people. Each member, viewers included, makes tokens
  for their own computers (up to 10 a project), sees only their own, and can
  revoke them; a person's tokens stop working and are deleted when they leave
  or are removed. The owner sees and can revoke every token, and alone makes
  tokens that belong to nobody, for build machines (`"shared": true`). Tokens
  made before this are of that kind.
- A project is a folder tree of text files, synced live between everyone who
  has it open, with shared cursors.
- File types are a project setting, not something read off the file name. A
  type says which grammar highlights a file and whether its contents are data
  (JSON or CSV). A game in development takes changes to every file but the
  ones the engine loads itself (scenes, resources, shaders, C#). Types match
  files by pattern (`*.enemy`), and one file can be given a type directly. So a
  `.enemy` file can be JSON underneath, and the game reads it as properties.
  See [File types and grammars](#file-types-and-grammars).
- Highlighting and syntax error marks come from Tree-sitter, for every language
  the same way. JSON and CSV files also get the strict check a game applies.
- CSV files open as a table, with a switch to the plain text. The table types
  into the same shared text, changing only the characters of the cell that was
  edited, so two people in different cells never collide.
- The game reports back. A running game checks each version of the data files
  it takes and tells the server how it went; the editor shows "Game: passed" or
  the engine's own error on the line it named. The server works out the last
  version that passed, and a game can ask for only that.
- A new version is recorded two seconds after edits stop, with the logins that
  edited. The History panel shows a file's versions as sittings (saves
  less than half an hour apart), shows each as the change it made, with lines
  added marked and lines taken out struck through, and can restore one.
  History is kept whole for a day, then one state an hour for a month, then
  one a day (`server/compact.ts`); snapshots and the text a game last passed
  are never dropped.
- Named snapshots tag the project at its current version.
- Export downloads every file as a zip.
- Read tokens for machines. Raw files are served as plain text and need a
  token:

  ```sh
  curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4477/raw/$PROJECT/manifest
  curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4477/raw/$PROJECT/files/data/enemies.json
  # add ?snapshot=name or ?version=N for an older state
  ```

- Everything happens in the page: files are created and renamed inline in the
  file list, deleting and restoring offer Undo, and history, snapshots and
  access live in a side panel. No browser pop-up dialogs are used.
- Works at phone width: the file list and side panel slide over the editor.
- Colour themes: Gruvbox (default), Solarized, Catppuccin and Rosé Pine, each
  light and dark, following the system setting unless one is picked.

## File types and grammars

The **File types** panel in the editor lists the project's types. Each has a
name, the patterns it matches, a grammar for highlighting, how it is stored
(text, JSON or CSV) and whether it is live. The first type in the list that
matches a file wins; the selector above the editor gives one file a type
whatever its name. The table is synced and versioned with the project, and
`/raw/<project>/manifest` reports each file's `type`, `format` and `live`, so
the command-line tool and the Godot addon never guess from a file name.

Grammars shipped: C#, CSS, GDScript, HTML, JavaScript, JSON, Lua, Python,
TOML, TypeScript and YAML. A grammar is two files, a compiled Tree-sitter parser
(`.wasm`) and a highlight query (`.scm`). Each one but GDScript is taken
unchanged from an npm package that publishes both; to add such a language,
add a line to `web/grammars.mjs` and run `npm run build`. GDScript's package
publishes only the parser's source, so `web/grammars/gdscript/` holds that
source compiled as it is (`build.sh`) and a highlight query written here. `npm test` loads every grammar,
compiles its query and parses a sample.

A language embedded in another is highlighted too, and gets error marks:
script and style inside HTML, for example. This follows the injection query
the outer grammar's package publishes, and applies when the embedded language
is one of the grammars above. It goes one level deep.

Nothing in this repo writes or adjusts a grammar. Languages with no published
parser and highlight query (GDScript's package ships no query; dialogue has
no grammar at all) are plain text until the custom grammar work is done.

Tree-sitter grammars are forgiving, so some text a compiler rejects shows no
error mark. That is why data files also get the strict check.

## Documents

A Markdown file is a document (`format: 'markdown'` in its file type). The
user-facing account is the Documents chapter of the docs; how it is built:

- **One text, two drawings.** `web/src/markdown.ts` is a CodeMirror extension
  over the Lezer Markdown parser. In Visual it hides markup with decorations
  everywhere but where the selection is, and stands widgets in for blocks
  (tables, queries, embeds, the properties block). Text is the same editor
  with those decorations off, so the file stays a plain `Y.Text` and nothing
  about sync, history or `beeduck pull` changes.
- **What a document means is in `shared/md.ts`**, as plain functions over text
  and a small `Project` interface: properties (`frontmatter`), links
  (`linksIn`, `candidates`, `resolve`), places a link can name in any kind of
  file (`placesIn`: headings, dialogue keys and labels, table rows, JSON
  names), `backlinks`, `retarget` (the edits that keep links right through a
  rename), values (`namesFor`, `show`), `query`, `search`, and `twoHomes` (a
  stat kept both in a table and in a document). `test/md.test.ts` holds these.
- **Values and queries are the dialogue expression reader** (`shared/talk-expr.ts`)
  with other names in scope: the document's properties, then the project's
  variables and named data. They read and never write, and nothing in a
  document runs code.
- **`web/src/md-render.ts` draws Markdown as DOM** for embeds, tables and
  queries, node by node from the parse tree. A document's text is never given
  to the browser as HTML.
- **A rename rewrites links** in the same Yjs transaction as the move
  (`renameFile` in `web/src/workspace.ts`), so collaborators never see the
  links broken.
- **A `.board` file is a board** (`format: 'board'`): columns of cards in one
  JSON file, drawn by `web/src/board.ts`. `shared/board.ts` holds the format
  and makes every change as the smallest text edit that says it: a move
  rewrites a card's `column` and `order` and nothing else, and `order` is a
  key that sorts between its neighbours' (`orderBetween`), so no other card
  is touched. The file is never rewritten whole.
- **A `*.translation.csv` file is the translation table** (`shared/translation.ts`,
  `web/src/translation.ts`): Godot's CSV translation layout, rows by line key,
  `_` columns for notes Godot skips (`_file`, `_speaker`, `_stale`). Bring in
  lines regenerates it from every dialogue file; the addon loads it into
  `TranslationServer` and `BeeDuckTalk.words()` looks lines up by key, and
  speakers by `speaker/Name`. The preview plays in a language through
  `Play.words`.
- Comments and line status (`shared/notes.ts`): kept beside a file in
  `<path>.comments`, one JSON object per line (thread, reply, archive, line).
  Editors write it as any file; a viewer's comment goes through
  `POST /api/projects/:id/comments`. The manifest leaves these files out
  unless asked with `?comments=1`, which `beeduck pull` does (`--no-comments`
  to skip). `from lines` in a view reads dialogue lines with status and owner.
- F9 in the game (`BeeDuck.show_in_editor()`): the position report carries a
  `show` counter; an open editor of that person goes to the line, and if the
  server answers `editors: 0` the game opens `/app#/p/<id>/<path>?at=<key>`.
- A view with nothing written in it shows a form (`drawSetup` in
  `web/src/view.ts`): source, columns, table or board. It writes the query text.
- The homepage demo (`web/src/demo.ts`) holds a sample of every kind of file,
  and each kind has a docs chapter of its own (`web/docs-layout.mjs`).
- **A `.view` file is a saved query** (`format: 'view'`) shown as a table or
  a board (`shared/view.ts`, `web/src/view.ts`). It holds no data: `writeBack`
  turns a change into an edit of the file the row came from (a CSV cell, a
  JSON or document property, a task's tick).
- Not built: pictures and other binary files, a graph, and the game reading
  a document's properties.

## Schemas

A data type (JSON or CSV) can name a schema: a JSON Schema file kept in the
project, such as `schemas/enemy.schema.json`, set in the File types panel.
Files of that type are checked against it as they are typed, in the text view
and in the table, with messages like "slime.health must be at least 1, but it
is 0" on the value at fault. The schema is a project file like any other: it
syncs, has history, and is pulled with the content.

- A CSV file is checked as a list of rows, each an object named by the header
  row, with cells read the way a game reads them (numbers, `true`/`false`,
  otherwise text).
- Checked keywords: `type`, `enum`, `const`, `minimum`, `maximum`,
  `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`,
  `maxLength`, `pattern`, `items`, `minItems`, `maxItems`, `uniqueItems`,
  `properties`, `required`, `additionalProperties`, `patternProperties`,
  `minProperties`, `maxProperties`, `anyOf`, `oneOf`, `allOf`, `not`, and
  `$ref` to `#` or `#/$defs/name` in the same file. Anything else (`format`,
  `if`, references to other files) is ignored, and the schema file says so
  with a warning on that keyword.
- The Godot addon (from 0.2.0) runs the same check in the game. A file that
  breaks its schema is held at its last good values, exactly like a file that
  does not parse, and the problem is in the game's report. The editor's and
  the game's checkers are held to the same cases (`test/schema-cases.json`).
- A schema that is missing or is not valid JSON checks nothing, in the editor
  and in the game.

## Compile reports

```sh
# what a version did when a game engine loaded it (lines and characters count from 0)
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  http://127.0.0.1:4477/raw/$PROJECT/reports -d '{
    "version": 12,
    "labels": { "engine": "Godot 4.7", "commit": "abc123", "dirty": false },
    "files": [{ "path": "data/enemies.json", "ok": false, "diagnostics": [{
      "range": { "start": { "line": 3, "character": 0 }, "end": { "line": 3, "character": 0 } },
      "severity": 1, "message": "Expected a value" }] }]
  }'
# read the last good state instead of the newest
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:4477/raw/$PROJECT/manifest?good=file"     # or good=project
```

Diagnostics use the Language Server Protocol's shape. A report is attached to
the version of the file's text it was made against. When reports disagree, the
latest one about that text stands. Each file in a manifest carries the
`version` its text is from, which is the version to ask `/files/` for.

### A check with nobody's game open

`godot --headless --path . res://addons/beeduck/check.tscn` with
`BEEDUCK_TOKEN` set takes the newest version, checks every file once, posts
the report and quits: 0 for all good, 1 for a problem, 2 when no check could
be made. `check/action.yml` is a GitHub action that fetches Godot and runs
it, used as `Amelia-Mowers/beeduck/check@main` from a game's own repository,
on the team's own Actions minutes. It is started from GitHub (by hand, on
push or on a schedule); BeeDuck holds no permission to start it.
`.github/workflows/check-action.yml` runs the action for real against a
server on the runner. A run measured about twenty seconds and one billed
minute for a small project.

## Pulling content into a game repo

The command-line tool copies a project into a folder of your game repo. In the
repo:

```sh
alias beeduck="node /path/to/beeduck/cli/beeduck.ts"
beeduck init --project <project id>      # add --server <url> if you host your own
beeduck login                  # you approve a code in the browser, signed in; a read token of yours is saved
beeduck status                 # what changed upstream, what you edited locally
beeduck pull                   # write the files into content/ and update beeduck.lock
beeduck pull --snapshot playtest-1
```

To start from a folder of content that is not in BeeDuck yet, `beeduck init
--create "Name"` makes a new project from the text files in `content/` (or
`--dir`). It says what it would send, prints a page address and a code, and
sends nothing until you approve that in the browser, signed in. The project is
yours, with the files as its first version; the folder is left set up, with a
read token of yours saved, and pulled. Files that are not text, hidden files
and Godot's `.import` and `.uid` files are left out and listed. What is sent
must be exactly what was approved (the same number of files and bytes), and
the account's plan limits apply.

`beeduck login` asks the server for a sign-in, prints a page address and an
eight-character code, and waits. Whoever ran it opens the page while signed in as a member of the project,
sees which project is asked for and the same code, and approves or refuses.
The read token is made when the tool collects it, which only the tool that
started the sign-in can do, and is listed in the Access panel as "Command
line". A request runs out after ten minutes. Without a browser to hand (a
build machine), use `BEEDUCK_TOKEN` or `beeduck trust --token <token>` with a
token from the Access panel.

`beeduck.json` (settings) and `beeduck.lock` (the version and checksum of every
pulled file) are meant to be committed; `init` adds `.beeduck-token` to
`.gitignore`. A pull that would overwrite or delete a file you edited locally
changes nothing and exits with code 2; `--force` discards the local edits.

The token is this computer's secret and `beeduck.json` is a committed file
anyone with the repo can change, so the two are kept apart:

- `.beeduck-token` holds the token and the server it was approved for.
  `beeduck trust` (and Save on the addon's BeeDuck tab) records the server in
  `beeduck.json` as approved. A token file with no server line is for
  `https://beeduck.app`.
- If `beeduck.json` names any other server, nothing is sent, with or without
  `--force`, until `trust` or Save is run again on this computer.
- A token from `--token` or `BEEDUCK_TOKEN` is for `--server` or
  `BEEDUCK_SERVER`, or the public server when neither is given.
- Servers must be HTTPS unless they are on this computer (`127.0.0.1`,
  `localhost`).
- The tool does not write or delete through a link: if any part of the path to
  a file under the content folder is a symlink, it stops before changing
  anything.

## Loading content in Godot

Copy `godot/addons/beeduck` into your game's `addons/` folder and enable the
plugin; it adds a `BeeDuck` autoload. It reads the same `beeduck.json` and
`.beeduck-token` the command-line tool uses, from the project root.

The plugin also adds a **BeeDuck** page to the editor, beside 2D, 3D and
Script (also under Project → Tools → Open BeeDuck settings). **Connect** opens
a page in the browser and shows a code; there, signed in, you check the code,
pick one of your projects (or name a new one) and approve, and the page fills
itself in and saves with a read token of yours (`POST /api/connect-start`,
then `connect-claim`, the same shape as `beeduck login`). To do it by hand,
turn on **Enter a token by hand**, paste a read token (the project ID is
filled in from it), then **Test connection** and **Save**. The server is https://beeduck.app unless you
enter your own. The token goes to `.beeduck-token`, which is added to
`.gitignore`; it is never written to `project.godot` and is not shown again
after saving.

A game in development loads the project the first time a script asks for
content, before its first frame, waiting up to four seconds. After that it
checks for changes in the background.

```gdscript
# Data files (any file whose type is stored as JSON or CSV) read as properties.
@export var enemies: BeeDuckData            # set path to "data/enemies.json" in the inspector
var items := BeeDuck.open("data/items.csv") # or get one in code

func _process(_delta):
    health_bar.max_value = enemies.slime.health   # always the current value
    damage = items.sword.damage                   # CSV rows are keyed by the first column

func _ready():
    enemies.changed.connect(rebuild)   # only for things derived from the data

# Any file as raw text.
var script_text: String = BeeDuck.get_text("notes/intro.txt")
```

Content comes from one of three sources:

| Source | What the game loads | How to pick it |
| --- | --- | --- |
| `cloud` | The project's current version; the server tells the game when it changes (`GET /raw/<project>/wait?after=<version>`), with a check every 30 seconds as a safety net | The default when a token is present |
| `good` | The current project, with each file at the last version of it that passed a check | `-- --beeduck-source=good` |
| `good-project` | The last project version that passed as a whole | `-- --beeduck-source=good-project` |
| `snapshot:<name>` | A named snapshot, fetched once | `-- --beeduck-source=snapshot:playtest-1` |
| `local` | The committed copy that `beeduck pull` wrote | The default without a token; always in exported builds |

The source can also be set with the `BEEDUCK_SOURCE` environment variable or
the `beeduck/source` project setting.

- Data is updated in place, so a value read at the point of use is always
  current and a Dictionary taken once (`var slime = enemies.slime`) keeps up.
- JSON that does not parse is not applied: the game keeps the last good values
  and `BeeDuck.errors` says why.
- The game can add rules of its own with `BeeDuck.add_check(path, callable)`:
  the callable gets the parsed contents and returns problems such as
  `{ "message": "A slime needs health above zero", "find": "\"health\"" }`.
  Content that breaks a rule is held back like content that does not parse,
  and the editor shows the message on the text named by `find`.
- A game on the `cloud` source posts a compile report for the data files in
  each version it takes (turn it off with the `beeduck/report` project
  setting). Reports only describe: the server never changes content because of
  one. `good` and `good-project` games read the result and never run text that
  failed, or text nobody has checked while a passed version exists.
- Properties have no autocomplete or type checking. Reading something that is
  not there is an error in debug builds, said once, and the message names the
  actual cause: the game is not connected to a project, no token is saved on
  this computer, the server could not be reached or refused the token, the
  snapshot does not exist, the project has no such file (its files are
  listed), the file is not data or could not be read, or the key is missing
  (the keys it has are listed). `BeeDuck.explain(path, key)` returns the same
  sentence.
- If the server cannot be reached, the game keeps the last version it fetched
  (cached under `user://beeduck`) and `BeeDuck.stale` turns true. It does not
  switch to the local copy.
- What a file is comes from the project's file types: a file reads as
  properties when its type is stored as JSON or CSV, and updates live when its
  type says so. Engine files (`.gd`, `.cs`, shaders, scenes, resources) never
  update live, whatever the project says. `"live": [...]` in `beeduck.json`
  replaces the project's choice with a list of extensions.
- The local copy gets the same information from `beeduck.lock`, which
  `beeduck pull` writes. Without it, only `.json` and `.csv` read as data.
- `addons/beeduck/status_overlay.gd` is a corner label showing the source,
  version and any held files in debug builds.

`godot/` is a demo project with three small scenes, each showing one thing
(keys 1, 2 and 3 change scene). In *talk*, a conversation written in BeeDuck
Talk (`dialogue/intro.bdtalk`) plays with choices; the line on screen follows
the file as it is typed: what was deleted is taken back and the rest is written
out from where the two still agree. Its lines read the boss's name and health
from `data/enemies.json`. In *health*, the boss's bar is as long as its health
in `data/enemies.json`. In *damage*, the knight strikes with the weapon in
`data/items.csv`. The game adds a rule of its own (the boss needs health above
zero).
The art is Kenney's Tiny Dungeon pack (CC0); see `godot/demo/assets/CREDITS.txt`.
The logo is in `assets/`.

### Dialogue (addon 0.3.0)

BeeDuck Talk is a dialogue language for `.bdtalk` files that can be edited
while the game is in the middle of a conversation.

```
~ gate
Guard: [#stern] Halt. You have {{player.gold}} gold.
- A friend.
    $> guard.trust += 1
    => inside
- Leave. => END
```

- Every line a conversation can stop on carries a key, as in
  `[k3f9x2] Guard: Halt.` The server writes the keys (`server/sync.ts`) and
  keeps each one unique in the project; the editor hides them
  (`web/src/talk.ts`). A game holds its place by key, so an edit above the
  line it is on moves nothing.
- A label (`~ name`) is a marker, as in Dialogue Manager: a conversation that
  reaches the next one walks on past it. (The parsers' trees still call a
  label's lines a `section`; in words and in the addon's API it is a label.)
- A section is a stretch of the file with properties: `@town [#location=town]`
  to `@end town`, at the left edge, nested but not overlapping. The parsers
  put `open` and `close` steps in the tree; the compilers give every step the
  sections its line number falls in, so a line's properties do not depend on
  how the conversation reached it. `=>< town` comes back at the `close`.
- Choices belong to the line directly above them. A line that ends a branch
  of a condition takes the choices that follow the condition (decided when
  the file is compiled). Choices that still stand alone are offered under the
  words already on screen, `line.repeated`.
- `data items = "data/items.csv"` names a data file for dialogue to read. The
  game hands expressions a read-only copy (`BeeDuck.talk_data`) in which a
  number with no fraction is whole; `shared/talk-expr.ts` reads the same file
  the same way (`readData`, `Data`), and `variableProblems` marks a row or
  column that is not there.
- A line emptied of its text keeps its key while the cursor is on it, so it can
  be rewritten in place; the editor removes the key when the cursor leaves.
- One hand-written parser, twice: `shared/talk.ts` for the editor and the
  server, `godot/addons/beeduck/talk_parser.gd` for the game. Both are held to
  `test/talk-cases.json`.
- What is inside `{{ }}`, after `if` and after `$>` is run by Godot's
  `Expression` against the names the game gives: those passed to `start()`,
  those registered with `BeeDuck.register_name()`, then autoloads. Nothing else
  can be named. A `$>` that calls a function still running holds the
  conversation until it finishes.
- Square brackets around words give them a property, `[wavy]so[/wavy]`, with
  BBCode as the properties a RichTextLabel can already draw. The run reads the
  words into `line.text` (BBCode), `line.plain` and `line.parts` (each run of
  words with its properties). A `[#tag]` in the middle is taken out and handed
  over in `line.marks`, placed by letters of `plain`. A tag after the speaker
  belongs to the line (`[#mood=angry]` reads as `line.properties.mood`). Both
  parsers refuse a property that is not closed; a backslash makes a character
  plain. The example box draws parts as BBCode letter by letter, knows `wait`
  and `speed`, and has `styles` for properties of the game's own.
- `[once]` on a choice or a line, an indented `once` block (a node with a key;
  every step inside one carries `within`, so being shown inside it marks it),
  and `seen("key")` in expressions. The game's position report carries `seen`
  (the keys seen), and `POST /ask` takes `{ seen: { key, on } }`: the editor
  shows the state beside each mark and flips it (`SeenWidget` in `web/src/talk.ts`). Tracking is lazy:
  the parser lists the keys a file asks about (`watched`), the memory keeps a
  line seen only if its key is watched or the choice is `[once]`, and the
  record goes into `save()` under `@seen` and through the journal, so `back()`
  takes it back.
- `temp asked = 0` declares a variable that starts again with each
  conversation (`temps` in the program, reset in `begin`); a `var` persists.
  `start(section, names, values)` sets variables first, and `run.values()`
  gives those the file can name.
- Entries: `~ gate [entry]` and `@cellar [entry]` mark where the game starts
  conversations (`entriesOf`, `entry_names()`). Sections mean nothing more than
  they did. The Godot project setting `beeduck/talk_entries` (off, warn,
  strict) says what starting anywhere else does; the editor does not enforce it.
- Random lines: `%`, `%3` and `% [if cond]` before a line or a jump, or a bare
  `%` over indented lines, Dialogue Manager's form. The parser makes one
  `random` node of `%` lines that follow each other; `Play.chance` and
  `BeeDuckTalk.chance` are what picks, so tests and seeded games give their own.
- Imports: `import "town/market.bdtalk" as market` and `=> market/stalls`,
  Dialogue Manager's form. Both runtimes make one program of a file and every
  file it reaches through imports, each file once (so cycles are fine), with
  labels kept per file. A file names the variables and data of itself and of
  the files it imports directly (`scope` in the program); names stay unique
  across the project. `importProblems` checks what takes reading the other file.
- Variables: `var gold = 10` declares one, named once in the project, `set gold -= 3`
  changes it using variables only, and `$>` may not. The game holds them in
  `BeeDuck.memory` (`beeduck_memory.gd`), which records every change, so
  `run.back()` can show the line before with the variables as they were when
  the conversation left it. The game reports the values with its place; the
  editor shows them beside each `var` line and can ask the asker's own game to
  set one or go back (`POST /api/projects/:id/ask`, a short queue delivered on
  the game's wait under `asks`, only to an addon that sends `ask=`).
- Preview: `shared/talk-play.ts` plays a file in the browser with variables
  and no game, and `shared/talk-expr.ts` works out the variable-only part of
  an expression, with what is the game's as an unknown: `false and game.x()`
  is false, `true and game.x()` cannot be told. `preview` is true there and
  false in the game. `test/talk-expr-cases.json` holds the evaluator and
  Godot to the same answers, and the variable-only plays in
  `test/talk-plays.json` are run by both.
- `BeeDuck.open_dialogue(path)` gives a `BeeDuckTalk`; `start(name, names)`
  gives a `BeeDuckTalkRun` with `line_shown`, `line_changed`, `waiting_changed`
  and `ended`. `test/talk-plays.json` is the record of what each edit does to
  a conversation in progress.

- A choice's `[if …]` says when it may be taken: when false the game still gets
  the choice, with `allowed` false. `[show_if …]` leaves a choice out.
- Path here (`shared/talk-walk.ts`, `waysTo`): a breadth-first search over the
  preview's own runner for every different state a conversation can reach a
  line in, trying each `%` line and both answers to a game-only condition;
  `Play.follow(way)` walks one.
- The Game panel in the editor (beside Preview, never open with it) drives the
  asker's own game: Go here (`POST /api/projects/:id/jump`), Back, Restart and
  setting values (`POST /api/projects/:id/ask`: `back`, `restart`, `set`, `seen`,
  `walk`, `stop`). Path here in Game mode finds the ways from the values the
  game reports and hands the game the route; `BeeDuckTalkRun.walk()` takes it
  step by step, running `$>` lines for real, and reports `walk: { left, said }`
  sends the asker's own running game to the line under the cursor. The request
  rides on the answer to the game's wait for changes, and goes only to games
  reading with a read token of that person's own.
- The editor marks the line a running game is on: the game posts it
  (`POST /raw/:project/position`), and the server shows it to everyone with
  the project open as its own presence (`Room.game` in `server/sync.ts`). Kept
  in memory only, for 45 seconds unless said again.

The full description is on the site: `web/site/docs/dialogue.html`.

### Scripts from the project (addon 0.2.0)

`BeeDuck.load_script("scripts/abilities.gd")` returns a GDScript file of the
project. It is the cloud's text, swapped in while the game runs, in a debug
build; otherwise it is the committed copy, loaded as Godot loads any script.

The trust asked for is the trust a repository asks for: whoever can edit the
project can change code that runs on teammates' computers, as whoever can push
can. The app says so where editors are added. A computer opts out with `BEEDUCK_SCRIPTS=off`, a game with the project
setting `beeduck/live_scripts = false`. (Addon 0.2.0 instead asked each
computer to allow scripts; 0.3.0 removed that switch. Until December 2026 a
project also had to mark its GDScript type live; now every type is.)

Where scripts are not live they are never downloaded. When a
live script changes, the new text is compiled on its own first. If it compiles,
the script object the game holds takes it, and objects already made from it
keep their values. If it does not, nothing is swapped, the last version that
compiled stays in use, and the game's report carries the compiler's message
and line. C#, shaders, scenes and resources are never taken live.

Reports also say which commit of the game made them (`commit`, `dirty`), asked
of git once when the game is run from the Godot editor.

## Layout

- `server/` — HTTP API, sign-in, raw file serving and live sync (`core.ts`,
  shared by both hosts), and the Node host around it (`app.ts`, `node-db.ts`).
  Runs as TypeScript directly; there is no server build step.
- `worker/` — the Cloudflare host: a Worker and a Durable Object around the
  same core.
- `shared/` — file type rules used by both the server and the browser.
- `web/` — the browser app (served at `/app`), bundled by esbuild, the grammars
  it ships, and the site at the root address (`web/site`).
- `cli/` — the `beeduck` command-line tool, with no dependencies.
- `godot/` — the Godot addon (`addons/beeduck`), a demo scene and a test probe.
- `test/` — server, command-line and Godot tests (`node --test`). The Godot
  tests run only when a `godot` binary is on the PATH.
- `trailer/` — scripts that film the editor and the running demo game side by
  side on a virtual screen, and cut the footage into a trailer:
  `trailer/film.sh` films the takes and `trailer/edit.sh` cuts them into
  `trailer/out/trailer.mp4`, so it can be re-made when the product changes.
- `spikes/` — the five quick tests that preceded this code, with results.

## Not built yet

Filtering reports by their labels, a check run on demand from
CI, custom grammars and a dialogue format (a separate project; until then
nothing here is specific to dialogue), uploading a grammar from the editor
(grammars are added at build time for now), and running the parser off the
main thread.
