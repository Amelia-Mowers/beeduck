# BeeDuck for Godot

Loads a game's dialogue and data from a [BeeDuck](https://beeduck.app) project.
While the game runs in development, an edit made in the BeeDuck editor shows up
in the game a few seconds later, with no restart. Exported games read a copy
shipped with them and never use the network.

Needs Godot 4.6 or later, and a BeeDuck project: a free account at
https://beeduck.app, or a server you host yourself (the server is open source,
MIT, at https://github.com/Amelia-Mowers/beeduck).

## Set up

1. Put this folder at `addons/beeduck` in your project and enable **BeeDuck**
   in Project → Project Settings → Plugins.
2. Open the **BeeDuck** tab beside 2D, 3D and Script.
3. Choose **Connect**. A page opens in your browser and the tab shows a code;
   on the page, check the code matches, pick your project (or name a new one)
   and choose Connect. The tab fills itself in and saves.

Without a browser: turn on **Enter a token by hand**, paste a read token made
in the project's Access panel, choose **Test connection**, then **Save**.

Either way the game gets a read token: it can read the project and change
nothing. It is saved in `.beeduck-token`, which is added to `.gitignore`, and is
never written to `project.godot`. Each person on the team connects their own.
The token is sent only to the server shown when you connected or chose Save: if the project's
settings come to name another server, the game uses the local copy and says so
until you choose Save again.

A step-by-step version with pictures: https://beeduck.app/docs/godot

## Use

```gdscript
# A JSON or CSV file reads as properties.
var enemies := BeeDuck.open("data/enemies.json")
var items := BeeDuck.open("data/items.csv")   # rows are keyed by the first column

func _process(_delta: float) -> void:
    health_bar.max_value = enemies.slime.health   # always the current value
    damage = items.sword.damage

func _ready() -> void:
    enemies.changed.connect(rebuild)   # only for things you derive from the data

# Any file as text.
var intro: String = BeeDuck.get_text("notes/intro.txt")
```

Dialogue written in BeeDuck Talk (`.bdtalk` files) plays as a conversation that
keeps its place while the file is edited:

```gdscript
var gate := BeeDuck.open_dialogue("dialogue/gate.bdtalk")

func talk_to_guard() -> void:
    var box := preload("res://addons/beeduck/talk_box.gd").new()   # a plain box to start with
    add_child(box)
    box.play(gate.start("gate", { "guard": $Guard }))   # names the dialogue's expressions can use
```

The language, the signals for a box of your own, saving a conversation's place
and what each edit does to a running one: https://beeduck.app/docs/dialogue

`BeeDuckData` is also a resource: `@export var enemies: BeeDuckData`, then set
its Path in the Inspector.

## Where content comes from

| Source | What the game loads |
| --- | --- |
| Automatic | The cloud when a token is saved, otherwise the local copy |
| Cloud | The project's current version; the server tells the game when it changes |
| Last good | The newest version of each file that passed the game's checks |
| Snapshot | A named snapshot, for a playtest build |
| Local | The copy in the project folder, written by `beeduck pull` |

Exported games always use the local copy.

## When something is wrong

- Text that does not parse is not applied. The game keeps the last version
  that worked, and `BeeDuck.errors` says why.
- `BeeDuck.add_check(path, callable)` adds a rule of the game's own, such as
  "a slime needs health above zero". Content that breaks it is held back the
  same way, and the BeeDuck editor shows the message on the line.
- Reading something that is not there is an error in debug builds. The message
  names the cause: the game is not connected, the token was refused, the
  server could not be reached, the project has no such file, or the file has
  no such value. `BeeDuck.explain(path, key)` returns the same sentence.
- If the server cannot be reached, the game carries on with the last version
  it fetched.

## What it sends

In development the addon contacts only the server set on the BeeDuck tab. It
fetches the project's files with the read token, and reports back whether each
data file parsed and passed the game's checks (turn this off with the
`beeduck/report` project setting). While a conversation is on screen it also says which line of which dialogue file it is on, so the editor can mark it. It sends nothing else. Exported games make
no requests.

## Licence

MIT. See LICENSE.
