extends Node2D
## Three small scenes for showing BeeDuck. Each shows one thing, and everything
## it shows is read from the project's files at the moment it is used, so an
## edit in the web editor shows up while the game runs.
##
##   talk    A traveller talks to one character, in a conversation written in
##           BeeDuck Talk (dialogue/intro.bdtalk). The line on screen follows
##           the file as it is typed: what was deleted is taken back, and the
##           rest is written out from where the two still agree. The
##           conversation keeps its place through any edit.
##   health  The boss stands alone. Its health bar is as long as its health in
##           data/enemies.json, and grows or shrinks when that changes.
##   damage  The knight strikes the boss with the weapon in data/items.csv.
##
## Keys 1, 2 and 3 change scene; Space or Enter goes to the next line of
## dialogue or takes a choice, and Up and Down move between choices. To start on a scene: godot --path godot -- --scene=damage
##
## The world is drawn on one pixel grid: every sprite is the same scale and
## sits on whole pixels. Text and bars are drawn sharp on top of it.

const SHEET: Texture2D = preload("res://demo/assets/tiny_dungeon.png")
const TYPEFACE: Font = preload("res://demo/assets/nunito.ttf")
const STATUS := preload("res://addons/beeduck/status_overlay.gd")
const TILE: int = 16
const COLUMNS: int = 12
## Screen pixels to one pixel of the art. The window is 1280x720, so the world is 160x90.
const PIXEL: int = 8
const PIXELS_PER_HEALTH: float = 3.0
const LETTERS_PER_SECOND: float = 32.0
const ERASE_PER_SECOND: float = 60.0

const FLOOR_TILES: Array = [48, 49, 48, 48, 50, 48, 49, 48]
const WALL_TILE: int = 40
const BANNER_TILE: int = 29
const KNIGHT_TILE: int = 96
const ELDER_TILE: int = 84
const BOSS_TILE: int = 110
const SCENES: Array = ["talk", "health", "damage"]

var enemies: BeeDuckData = BeeDuck.open("data/enemies.json")
var party: BeeDuckData = BeeDuck.open("data/party.json")
var items: BeeDuckData = BeeDuck.open("data/items.csv")
var dialogue: BeeDuckTalk = BeeDuck.open_dialogue("dialogue/intro.bdtalk")

var scene: String = "talk"
var world: Node2D
var ui: Control
var _bold := FontVariation.new()

# talk
var speaker_label: Label
var line_label: Label
var choice_labels: Array = []
var run: BeeDuckTalkRun
var picked: int = 0
## What Marlow remembers of this conversation. The dialogue changes it with $>.
var marlow: Dictionary = { "asked": 0 }
var shown: String = ""
var line_revealed: bool = false
var letters_owed: float = 0.0

# health and damage
var boss: Sprite2D
var boss_home: Vector2
var knight: Sprite2D
var knight_home: Vector2
var bar_back: Panel
var bar_fill: Panel
var bar_label: Label
var boss_health: float = -1.0
var shown_max: float = 0.0
var strike_wait: float = 1.0
var boss_down: float = 0.0


func _ready() -> void:
	texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
	_bold.base_font = TYPEFACE
	_bold.variation_opentype = { TextServerManager.get_primary_interface().name_to_tag("wght"): 700 }
	for argument: String in OS.get_cmdline_user_args():
		if argument.begins_with("--scene=") and argument.trim_prefix("--scene=") in SCENES:
			scene = argument.trim_prefix("--scene=")
	var status := CanvasLayer.new()
	status.set_script(STATUS)
	add_child(status)
	# A build held on a tagged version says so, since nothing else on screen would.
	if BeeDuck.source == "snapshot":
		var held := CanvasLayer.new()
		add_child(held)
		var tag: Label = _label(30, Color(0.98, 0.74, 0.18))
		tag.text = "Playtest build: %s" % BeeDuck.snapshot
		tag.position = Vector2(28, 652)
		held.add_child(tag)
	# Rules only the game can know. Content that breaks one is held back, the
	# way content that does not parse is, and the editor shows the message.
	BeeDuck.add_check("data/enemies.json", _check_enemies)
	_build()


func _unhandled_input(event: InputEvent) -> void:
	if not event is InputEventKey or not event.pressed or event.echo:
		return
	var key: int = event.keycode
	if key >= KEY_1 and key <= KEY_3:
		scene = SCENES[key - KEY_1]
		_build()
	elif scene == "talk" and run != null and not run.line.is_empty():
		var choices: Array = run.line["choices"]
		if key == KEY_SPACE or key == KEY_ENTER:
			# Only once the line is written out, so nothing is skipped by a held key.
			if not line_revealed and shown != run.line["text"]:
				shown = run.line["text"]
			elif choices.is_empty():
				run.advance()
			else:
				run.choose(picked)
		elif (key == KEY_UP or key == KEY_DOWN) and not choices.is_empty():
			picked = posmod(picked + (1 if key == KEY_DOWN else -1), choices.size())


func _process(delta: float) -> void:
	if scene == "talk":
		_tick_talk(delta)
	else:
		_tick_boss(delta)


# ---- reading the live data --------------------------------------------------

## A value from a data file, or a fallback while the file is missing or the value is the wrong kind.
static func _value(data: Variant, keys: Array, fallback: Variant) -> Variant:
	for key: Variant in keys:
		if not data is Dictionary or not data.has(key):
			return fallback
		data = data[key]
	var number: bool = (data is float or data is int) and (fallback is float or fallback is int)
	return data if number or typeof(data) == typeof(fallback) else fallback


func _boss_name() -> String:
	return _value(enemies.data, ["warlord", "name"], "The Warlord")


func _boss_max() -> float:
	return maxf(1.0, _value(enemies.data, ["warlord", "health"], 120.0))


func _weapon_damage() -> float:
	var weapon: String = _value(party.data, ["knight", "weapon"], "sword")
	return maxf(0.0, _value(items.data, [weapon, "damage"], 7.0))


# ---- talk --------------------------------------------------------------------

## Start the conversation, with the things its expressions can name: the boss
## as the data file has it now, and what Marlow remembers.
func _start_talk() -> void:
	if run != null and not run.finished:
		run.stop()
	run = dialogue.start("", { "warlord": _value(enemies.data, ["warlord"], {}), "marlow": marlow })
	run.line_shown.connect(func(_line: Dictionary) -> void:
		shown = ""
		line_revealed = false
		picked = 0)
	# A conversation that ends starts over, so the scene never sits empty.
	run.ended.connect(func(_reason: String) -> void:
		if scene == "talk":
			_start_talk.call_deferred())
	run.begin()
	# Someone pressed "Jump game here" in the editor with nothing running: start there.
	if not BeeDuck.jump_requested.is_connected(_on_jump):
		BeeDuck.jump_requested.connect(_on_jump)


func _on_jump(path: String, key: String) -> void:
	if path == dialogue.path and scene != "talk":
		scene = "talk"
		_build()
		run.jump_to(key)


func _tick_talk(delta: float) -> void:
	var line: Dictionary = run.line if run != null else {}
	var text: String = line.get("text", "")
	speaker_label.text = line.get("speaker", "")
	# The line may have been rewritten while it is on screen. Take back what no
	# longer matches, one letter at a time, then write on from there.
	letters_owed += delta * (LETTERS_PER_SECOND if text.begins_with(shown) else ERASE_PER_SECOND)
	while letters_owed >= 1.0:
		letters_owed -= 1.0
		if not text.begins_with(shown):
			shown = shown.substr(0, shown.length() - 1)
		elif shown.length() < text.length():
			shown = text.substr(0, shown.length() + 1)
		else:
			letters_owed = 0.0
	line_label.text = shown
	# Reveal once per new line. Live rewrites animate the words without hiding the choices.
	if shown == text:
		line_revealed = true
	var choices: Array = line.get("choices", []) if line_revealed else []
	picked = clampi(picked, 0, maxi(0, line.get("choices", []).size() - 1))
	for i: int in choice_labels.size():
		var label: Label = choice_labels[i]
		label.visible = i < choices.size()
		if label.visible:
			label.text = ("▶ " if i == picked else "    ") + choices[i]["text"]
			label.modulate = Color(1, 1, 1, 1.0 if i == picked else 0.6)


# ---- health and damage -----------------------------------------------------------

## A boss with no health cannot be fought.
func _check_enemies(data: Variant) -> Array:
	var health: Variant = _value(data, ["warlord", "health"], 1.0)
	if health <= 0:
		return [{ "message": "The Warlord needs health above zero, or the fight ends before it starts", "find": "\"health\"" }]
	return []


func _tick_boss(delta: float) -> void:
	var full: float = _boss_max()
	if boss_health < 0.0:
		boss_health = full
		shown_max = full
	# Raising the boss's health tops it up by the same amount; lowering it caps it.
	if not is_equal_approx(full, shown_max) and absf(full - shown_max) < 0.5:
		shown_max = full
	var before: float = shown_max
	shown_max = move_toward(lerpf(shown_max, full, minf(1.0, delta * 3.5)), full, delta * 4.0)
	boss_health = clampf(boss_health + maxf(0.0, shown_max - before), 0.0, shown_max)

	if scene == "damage":
		if boss_down > 0.0:
			boss_down -= delta
			if boss_down <= 0.0:
				boss_health = full
				boss.visible = true
		else:
			strike_wait -= delta
			if strike_wait <= 0.0:
				strike_wait = maxf(0.3, _value(party.data, ["knight", "attack_seconds"], 0.9))
				_strike()

	var width: float = clampf(shown_max * PIXELS_PER_HEALTH, 60.0, 1100.0)
	var centre: float = (boss_home.x + TILE / 2.0) * PIXEL
	var top: float = boss_home.y * PIXEL - 56.0
	bar_back.position = Vector2(centre - width / 2.0 - 5.0, top - 5.0)
	bar_back.size = Vector2(width + 10.0, 34.0)
	bar_fill.position = Vector2(centre - width / 2.0, top)
	bar_fill.size = Vector2(width * clampf(boss_health / maxf(1.0, shown_max), 0.0, 1.0), 24.0)
	bar_fill.visible = bar_fill.size.x >= 1.0
	bar_label.text = "%s   %d / %d" % [_boss_name(), int(ceilf(boss_health)), int(roundf(shown_max))]
	bar_label.position = Vector2(centre - 500.0, top - 62.0)


func _strike() -> void:
	var damage: float = _weapon_damage()
	# The lunge moves in whole pixels of the art, so the knight never sits between two.
	var lunge := create_tween()
	lunge.tween_method(_lunge, 0.0, 1.0, 0.09)
	lunge.tween_method(_lunge, 1.0, 0.0, 0.16)
	await get_tree().create_timer(0.09).timeout
	boss_health = maxf(0.0, boss_health - damage)
	boss.modulate = Color(1.0, 0.5, 0.5)
	create_tween().tween_property(boss, "modulate", Color.WHITE, 0.2)
	_float_number(Vector2((boss_home.x + TILE) * PIXEL + 20.0, (boss_home.y + 8) * PIXEL), damage)
	if boss_health <= 0.0:
		boss_down = 1.6
		strike_wait = 2.2
		var blink := create_tween()
		for _i: int in 3:
			blink.tween_callback(func() -> void: boss.visible = false)
			blink.tween_interval(0.08)
			blink.tween_callback(func() -> void: boss.visible = true)
			blink.tween_interval(0.08)
		blink.tween_callback(func() -> void: boss.visible = false)


func _lunge(amount: float) -> void:
	knight.position = knight_home + Vector2(roundf(amount * 14.0), 0)


func _float_number(at: Vector2, amount: float) -> void:
	var big: bool = amount >= 10.0
	var label := _label(64 if big else 40, Color(1.0, 0.86, 0.4) if big else Color(1.0, 0.95, 0.8))
	label.text = "-%s" % (str(int(amount)) if is_equal_approx(amount, roundf(amount)) else "%.1f" % amount)
	label.position = at
	ui.add_child(label)
	var rise := create_tween()
	rise.set_parallel(true)
	rise.tween_property(label, "position:y", at.y - 60.0, 0.8).set_ease(Tween.EASE_OUT).set_trans(Tween.TRANS_QUAD)
	rise.tween_property(label, "modulate:a", 0.0, 0.8).set_ease(Tween.EASE_IN).set_trans(Tween.TRANS_QUAD)
	rise.chain().tween_callback(label.queue_free)


# ---- building a scene ---------------------------------------------------------

func _build() -> void:
	for child: Node in [world, ui]:
		if child:
			child.queue_free()
	world = Node2D.new()
	world.scale = Vector2(PIXEL, PIXEL)
	add_child(world)
	ui = Control.new()
	ui.mouse_filter = Control.MOUSE_FILTER_IGNORE
	add_child(ui)
	_build_room()
	boss_health = -1.0
	boss_down = 0.0
	strike_wait = 1.0
	shown = ""
	if scene == "talk":
		_sprite(KNIGHT_TILE, Vector2(48, 44))
		_sprite(ELDER_TILE, Vector2(88, 44))
		_build_dialogue_box()
		_start_talk()
	else:
		if scene == "damage":
			knight_home = Vector2(44, 52)
			knight = _sprite(KNIGHT_TILE, knight_home)
			boss_home = Vector2(76, 52)
		else:
			boss_home = Vector2(72, 52)
		boss = _sprite(BOSS_TILE, boss_home)
		bar_back = _panel(Color(0.1, 0.07, 0.06, 0.92), 8)
		bar_fill = _panel(Color(0.86, 0.3, 0.26), 4)
		bar_label = _label(34, Color(1, 0.97, 0.88))
		bar_label.size = Vector2(1000, 44)
		bar_label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
		ui.add_child(bar_label)


func _tile(index: int) -> AtlasTexture:
	var atlas := AtlasTexture.new()
	atlas.atlas = SHEET
	atlas.region = Rect2((index % COLUMNS) * TILE, (index / COLUMNS) * TILE, TILE, TILE)
	return atlas


## A sprite in the world, placed in whole pixels of the art.
func _sprite(tile: int, at: Vector2) -> Sprite2D:
	var sprite := Sprite2D.new()
	sprite.texture = _tile(tile)
	sprite.centered = false
	sprite.position = at
	world.add_child(sprite)
	return sprite


func _label(size: int, color: Color) -> Label:
	var label := Label.new()
	label.add_theme_font_override("font", _bold)
	label.add_theme_font_size_override("font_size", size)
	label.add_theme_color_override("font_color", color)
	label.add_theme_color_override("font_outline_color", Color(0.1, 0.07, 0.06))
	label.add_theme_constant_override("outline_size", 8)
	return label


func _panel(color: Color, radius: int, border: Color = Color.TRANSPARENT) -> Panel:
	var style := StyleBoxFlat.new()
	style.bg_color = color
	style.set_corner_radius_all(radius)
	if border.a > 0.0:
		style.border_color = border
		style.set_border_width_all(3)
	var panel := Panel.new()
	panel.add_theme_stylebox_override("panel", style)
	panel.mouse_filter = Control.MOUSE_FILTER_IGNORE
	ui.add_child(panel)
	return panel


func _build_room() -> void:
	for row: int in 6:
		for column: int in 10:
			_sprite(WALL_TILE if row < 2 else FLOOR_TILES[(column * 3 + row * 5) % FLOOR_TILES.size()], Vector2(column * TILE, row * TILE))
	for column: int in [2, 7]:
		_sprite(BANNER_TILE, Vector2(column * TILE, 8))


func _build_dialogue_box() -> void:
	var box := _panel(Color(0.11, 0.09, 0.1, 0.96), 14, Color(0.95, 0.71, 0.2))
	box.position = Vector2(60, 520)
	box.size = Vector2(1160, 168)
	speaker_label = _label(30, Color(0.95, 0.71, 0.2))
	speaker_label.position = Vector2(92, 534)
	ui.add_child(speaker_label)
	line_label = _label(38, Color(1, 0.97, 0.88))
	line_label.position = Vector2(92, 580)
	line_label.size = Vector2(1096, 100)
	line_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	ui.add_child(line_label)
	# Choices sit above the box, to the right, where the traveller's answer would come from.
	choice_labels = []
	for i: int in 3:
		var choice := _label(32, Color(0.95, 0.71, 0.2))
		choice.position = Vector2(860, 372 + i * 46)
		choice.visible = false
		ui.add_child(choice)
		choice_labels.append(choice)
