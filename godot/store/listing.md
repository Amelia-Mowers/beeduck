# Godot Asset Store listing

What to enter at https://store.godotengine.org when submitting the addon. The
pictures are in this folder. The file to upload is the addon zip, which the
site build writes to `web/dist/beeduck-godot-addon.zip` (the same file served
at https://beeduck.app/beeduck-godot-addon.zip).

## Upload Asset form

| Field | Value |
| --- | --- |
| Publisher name | BeeDuck |
| Publisher URL slug | beeduck |
| Asset name | BeeDuck |
| Asset URL | beeduck |

## Settings

**Summary**

Edit your game's dialogue and data together in a browser, and see each change in the running game a few seconds later.

**Description**

BeeDuck is a shared editor for the words and numbers in a game: dialogue, enemy stats, item tables. The whole team edits the same files at the same time in a browser. This addon connects a Godot game to a BeeDuck project, so that while the game is running in development, a change made in the editor appears in the game a few seconds later without a restart.

What the addon does:

- Reads JSON and CSV files as properties: `BeeDuck.open("data/enemies.json").slime.health`. The value is current every time it is read.
- Plays dialogue written in BeeDuck Talk, a small language with choices, conditions and jumps: `BeeDuck.open_dialogue("dialogue/gate.bdtalk").start()`. A conversation keeps its place while the file is edited, the editor shows which line your game is on, and a button there takes the game to any other line.
- Gives writers their own variables (`var gold = 12`, `set gold -= 10`) with no game code, saved and restored with `BeeDuck.memory`. The editor shows each variable's value in the running game and changes it with a click.
- Lets dialogue read the project's JSON and CSV files (`{{items.sword.damage}}`), and call your game through GDScript expressions run against objects your game names.
- Gives a stretch of dialogue properties, such as a location or music, with sections: every line inside carries them however the conversation got there.
- Goes back a line with `run.back()`, with the variables put back as they were.
- Comes with a plain dialogue box to start from. Conversations can also be played in the browser editor with no game running.
- Reads any other file as text with `BeeDuck.get_text(path)`.
- Keeps the game running when someone makes a mistake. Text that does not parse, or that breaks a rule the game adds with `BeeDuck.add_check()`, is not applied; the game keeps the last version that worked, and the editor shows the problem on the line.
- Loads a named snapshot instead of the current version, for a playtest build.
- Adds a BeeDuck tab to the editor. Choose Connect, pick your project on the page that opens in your browser, and the game is set up: no token to copy.
- Explains what is wrong when a value cannot be read: not connected, token refused, server unreachable, no such file, or no such value.

Exported games read a copy of the content shipped with them and never use the network.

The addon needs a BeeDuck project to connect to. Accounts at https://beeduck.app are free, and the server is open source (MIT) if you would rather host it yourself. In development the addon contacts only that server: it fetches the project's files, reports whether each file parsed, and says which line of dialogue a conversation is on. It sends nothing else.

Getting started, with pictures: https://beeduck.app/docs/godot

**Tags:** dialogue, data, collaboration, live-reload, json, csv, tools

**Asset type:** Addon

**License:** MIT

**Link to source code:** https://github.com/Amelia-Mowers/beeduck

**AI usage disclosure**

The addon's code, its documentation and this listing were written with an AI coding assistant (Claude), directed and reviewed by the author, and are covered by automated tests run against Godot 4.7. The logo was made the same way. The art in the screenshots is Kenney's Tiny Dungeon pack (CC0), which is not part of the addon.

## Media

| Picture | File | Shows |
| --- | --- | --- |
| Thumbnail (16:9, 1280×720) | `thumbnail.png` | The BeeDuck mark and name |
| Screenshot | `editor-and-game.png` | A file being edited beside the running game |
| Screenshot | `settings.png` | The BeeDuck tab in the Godot editor |
| Video (optional) | the trailer, once it is on YouTube | |

## Version

| Field | Value |
| --- | --- |
| Version name | 0.5.0 |
| Minimum Godot version | 4.6 |
| Changelog | The block below, pasted as it is: one line per change |

**Changelog**

```
0.5.0
- Variables for writers: "var gold = 10" in a dialogue file, changed with "set gold -= 3". No game code needed. The game reads and writes them as BeeDuck.memory.gold, with a changed signal, save() and restore().
- Back: run.back() shows the line before and puts the variables back as they were. The example box has a Back button in debug builds.
- Dialogue reads the project's data: write data items = "data/items.csv", then {{items.sword.damage}}. Read-only.
- Sections: "@town [#location=town]" to "@end town" gives every line inside those properties, however the conversation got there.
- Properties on words: [wavy]so[/wavy] reaches the game in line.parts, with BBCode drawn by the example box. Tags in the middle of a line ([#wait=0.5]) arrive in line.marks.
- The example box writes letter by letter, and can save and resume a conversation with its variables.
- Choices written after an if/else belong to the line that ends each branch. Choices after a set or $> are offered under the words already on screen (line.repeated), where 0.4 showed them with no words.
- The editor shows your running game's variables beside each var line, sets them with a click, and can send the game back a line.
- BeeDuck.register_name() is documented: give every conversation a node, object or Dictionary by name.
- A choice list where nothing can be taken reports an error and goes on, where 0.4 left the conversation stuck.
- %= in $> lines. Setting part of a value ($> player.position.x = 5) is refused with a reason, where 0.4 did nothing.
- Changed names: "~ name" is now called a label. line.section is line.label, and section_names() is label_names().

0.4.0
- A Connect button on the BeeDuck tab. It opens a page in your browser where you pick the project (or name a new one) and approve; the tab fills itself in and saves.
- No token to copy. Pasting one by hand is still there under "Enter a token by hand".

0.3.0
- BeeDuck Talk, a dialogue language (.bdtalk files) that can be edited while the game is in the middle of a conversation.
- BeeDuck.open_dialogue(path) gives a dialogue; start() gives a conversation that keeps its place through edits.
- Conditions, values and changes in dialogue are GDScript expressions.
- An example dialogue box: res://addons/beeduck/talk_box.gd.
- The editor marks the line your running game is on, and a button there takes the game to the line under the cursor.
- Live scripts no longer need to be allowed on each computer. A project that marks its scripts live is trusting its editors as a repository trusts its contributors. Set BEEDUCK_SCRIPTS=off to opt a computer out.
- A check that runs once and quits, for build machines: res://addons/beeduck/check.tscn, or BeeDuck.check_all(). A GitHub action runs it.

0.2.0
- The game checks data against the project's schema.
- Edits arrive at once: the server tells the game, with no more asking every 3 seconds.
- Project scripts can run live with BeeDuck.load_script().
- Scripts that do not compile are reported with the line.
- Reports say which commit of the game made them.

0.1.1
- The read token is sent only to the server it was saved for, and only over HTTPS unless the server is on this computer.

0.1.0
- First release.
```
