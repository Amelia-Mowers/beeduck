extends Node2D
## A small fight that never ends, for showing BeeDuck: a knight and a boss
## trade blows while they talk. Every number and every line of dialogue is read
## from the project's files at the moment it is used, so an edit in the web
## editor shows up while the game runs.
##
##   data/enemies.json     the boss: health, damage, how often it strikes
##   data/party.json       the knight
##   data/items.csv        the knight's weapon damage
##   dialogue/intro.json   lines keyed by name; each says who speaks and which
##                         line comes next
##
## The scene is built in code so it is one file to read.

const SHEET: Texture2D = preload("res://demo/assets/tiny_dungeon.png")
const STATUS := preload("res://addons/beeduck/status_overlay.gd")
const TYPEFACE: Font = preload("res://demo/assets/nunito.ttf")
const TILE: int = 16
const COLUMNS: int = 12
const PIXELS_PER_HEALTH: float = 3.0
const LETTERS_PER_SECOND: float = 30.0
const LINE_HOLD_SECONDS: float = 2.4

const FLOOR_TILES: Array = [48, 49, 48, 48, 50, 48, 49, 48]
const WALL_TILE: int = 40
const BANNER_TILE: int = 29
const KNIGHT_TILE: int = 96
const BOSS_TILE: int = 110

var enemies: BeeDuckData = BeeDuck.open("data/enemies.json")
var party: BeeDuckData = BeeDuck.open("data/party.json")
var items: BeeDuckData = BeeDuck.open("data/items.csv")
var dialogue: BeeDuckData = BeeDuck.open("dialogue/intro.json")

var knight: Dictionary
var boss: Dictionary
var speaker_label: Label
var line_label: Label
var line_id: String = ""
var line_shown: float = 0.0
var line_text: String = ""
var line_held: float = 0.0
var _bold := FontVariation.new()


func _ready() -> void:
	texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
	_bold.base_font = TYPEFACE
	_bold.variation_opentype = { TextServerManager.get_primary_interface().name_to_tag("wght"): 700 }
	_build_room()
	knight = _build_fighter(KNIGHT_TILE, Vector2(390, 400), 11.0, Color(0.45, 0.78, 0.42))
	boss = _build_fighter(BOSS_TILE, Vector2(890, 380), 15.0, Color(0.86, 0.3, 0.26))
	_build_dialogue_box()
	var status := CanvasLayer.new()
	status.set_script(STATUS)
	add_child(status)
	# A rule only the game can know: the editor shows it on the line, and the
	# game keeps the last good script until it is fixed.
	BeeDuck.add_check("dialogue/intro.json", _check_dialogue)


# ---- reading the live data --------------------------------------------------

## A value from a data file, or a fallback while the file is missing or broken.
static func _value(data: Variant, keys: Array, fallback: Variant) -> Variant:
	for key: Variant in keys:
		if not data is Dictionary or not data.has(key):
			return fallback
		data = data[key]
	return data if typeof(data) == typeof(fallback) or (data is float and fallback is float) or (data is int and fallback is float) else fallback


func _boss_stats() -> Dictionary:
	return {
		"name": _value(enemies.data, ["warlord", "name"], "The Warlord"),
		"health": maxf(1.0, _value(enemies.data, ["warlord", "health"], 120.0)),
		"damage": _value(enemies.data, ["warlord", "damage"], 6.0),
		"seconds": maxf(0.3, _value(enemies.data, ["warlord", "attack_seconds"], 1.6)),
	}


func _knight_stats() -> Dictionary:
	var weapon: String = _value(party.data, ["knight", "weapon"], "sword")
	return {
		"name": _value(party.data, ["knight", "name"], "Sir Quill"),
		"health": maxf(1.0, _value(party.data, ["knight", "health"], 80.0)),
		"damage": _value(items.data, [weapon, "damage"], 7.0),
		"seconds": maxf(0.3, _value(party.data, ["knight", "attack_seconds"], 1.1)),
	}


# ---- the fight ---------------------------------------------------------------

func _process(delta: float) -> void:
	var knight_stats: Dictionary = _knight_stats()
	var boss_stats: Dictionary = _boss_stats()
	_tick(knight, knight_stats, boss, delta)
	_tick(boss, boss_stats, knight, delta)
	_draw_bar(knight, knight_stats, delta)
	_draw_bar(boss, boss_stats, delta)
	_tick_dialogue(delta)


func _tick(fighter: Dictionary, stats: Dictionary, target: Dictionary, delta: float) -> void:
	if fighter["health"] < 0.0:
		fighter["health"] = stats["health"]  # first frame: start full
	fighter["health"] = minf(fighter["health"], stats["health"])
	if fighter["down"] > 0.0:
		fighter["down"] -= delta
		if fighter["down"] <= 0.0:
			fighter["health"] = stats["health"]
			create_tween().tween_property(fighter["sprite"], "modulate:a", 1.0, 0.3)
		return
	if target["down"] > 0.0:
		return
	fighter["wait"] -= delta
	if fighter["wait"] > 0.0:
		return
	fighter["wait"] = stats["seconds"]
	_strike(fighter, target, float(stats["damage"]))


func _strike(fighter: Dictionary, target: Dictionary, damage: float) -> void:
	var sprite: Sprite2D = fighter["sprite"]
	var home: Vector2 = fighter["home"]
	var reach: Vector2 = home.lerp(target["home"], 0.35)
	var lunge := create_tween()
	lunge.tween_property(sprite, "position", reach, 0.1).set_trans(Tween.TRANS_QUAD).set_ease(Tween.EASE_OUT)
	lunge.tween_property(sprite, "position", home, 0.18).set_trans(Tween.TRANS_QUAD).set_ease(Tween.EASE_IN)
	await get_tree().create_timer(0.1).timeout
	target["health"] = maxf(0.0, target["health"] - damage)
	var hurt: Sprite2D = target["sprite"]
	hurt.modulate = Color(1.0, 0.45, 0.45, hurt.modulate.a)
	create_tween().tween_property(hurt, "modulate", Color(1, 1, 1, hurt.modulate.a), 0.25)
	_float_number(target["home"] + Vector2(target["height"] * 0.5 + 10.0, -40), damage)
	if target["health"] <= 0.0:
		target["down"] = 1.8
		target["wait"] = 0.6
		create_tween().tween_property(hurt, "modulate:a", 0.0, 0.4)


func _float_number(at: Vector2, amount: float) -> void:
	var label := _label(34, Color(1.0, 0.92, 0.6))
	label.text = "-%s" % (str(int(amount)) if is_equal_approx(amount, roundf(amount)) else "%.1f" % amount)
	label.position = at + Vector2(-20, 0)
	add_child(label)
	var rise := create_tween()
	rise.set_parallel(true)
	rise.tween_property(label, "position:y", at.y - 70.0, 0.7)
	rise.tween_property(label, "modulate:a", 0.0, 0.7)
	rise.chain().tween_callback(label.queue_free)


func _draw_bar(fighter: Dictionary, stats: Dictionary, delta: float) -> void:
	# The bar's length is the fighter's full health, so raising it in the editor
	# makes the bar grow on screen.
	fighter["shown_max"] = lerpf(fighter["shown_max"], float(stats["health"]), minf(1.0, delta * 8.0)) if fighter["shown_max"] > 0.0 else float(stats["health"])
	var width: float = clampf(fighter["shown_max"] * PIXELS_PER_HEALTH, 60.0, 560.0)
	var home: Vector2 = fighter["home"]
	var top: float = home.y - fighter["height"] / 2.0 - 64.0
	var back: ColorRect = fighter["bar_back"]
	var fill: ColorRect = fighter["bar_fill"]
	var label: Label = fighter["label"]
	back.position = Vector2(home.x - width / 2.0 - 4.0, top - 4.0)
	back.size = Vector2(width + 8.0, 30.0)
	fill.position = Vector2(home.x - width / 2.0, top)
	fill.size = Vector2(width * clampf(fighter["health"] / maxf(1.0, fighter["shown_max"]), 0.0, 1.0), 22.0)
	label.text = "%s   %d / %d" % [stats["name"], int(ceilf(fighter["health"])), int(stats["health"])]
	label.position = Vector2(home.x - 280.0, top - 48.0)


# ---- the dialogue ------------------------------------------------------------

func _tick_dialogue(delta: float) -> void:
	var lines: Variant = _value(dialogue.data, ["lines"], {})
	if lines.is_empty():
		speaker_label.text = ""
		line_label.text = ""
		return
	if not lines.has(line_id):
		line_id = _value(dialogue.data, ["start"], "")
		if not lines.has(line_id):
			line_id = lines.keys()[0]
		line_shown = 0.0
		line_held = 0.0
	var line: Dictionary = lines[line_id] if lines[line_id] is Dictionary else {}
	var text: String = str(line.get("text", ""))
	if text != line_text:
		# The writer changed this line while it was on screen: keep what still
		# matches and type out the rest.
		var same: int = 0
		while same < text.length() and same < line_text.length() and text[same] == line_text[same]:
			same += 1
		line_shown = minf(line_shown, float(same))
		line_text = text
		line_held = 0.0
	line_shown = minf(line_shown + delta * LETTERS_PER_SECOND, float(text.length()))
	speaker_label.text = str(line.get("speaker", ""))
	line_label.text = text.substr(0, int(line_shown))
	if int(line_shown) >= text.length():
		line_held += delta
		if line_held >= LINE_HOLD_SECONDS:
			var next: String = str(line.get("next", ""))
			line_id = next if lines.has(next) else str(_value(dialogue.data, ["start"], ""))
			line_shown = 0.0
			line_held = 0.0
			line_text = ""


## Every line must say something, and must go on to a line that exists.
func _check_dialogue(data: Variant) -> Array:
	var problems: Array = []
	if not data is Dictionary or not data.get("lines") is Dictionary:
		return [{ "message": "The script needs a \"lines\" section" }]
	var lines: Dictionary = data["lines"]
	var start: String = str(data.get("start", ""))
	if not lines.has(start):
		problems.append({ "message": "The script starts at \"%s\", but there is no line with that name" % start, "find": "\"%s\"" % start })
	for id: String in lines:
		var line: Variant = lines[id]
		if not line is Dictionary or str(line.get("text", "")).strip_edges() == "":
			problems.append({ "message": "The line \"%s\" has nothing to say" % id, "find": "\"%s\"" % id })
			continue
		var next: String = str(line.get("next", ""))
		if next != "" and not lines.has(next):
			problems.append({ "message": "The line \"%s\" goes on to \"%s\", but there is no line with that name" % [id, next], "find": "\"%s\"" % next })
	return problems


# ---- building the scene -------------------------------------------------------

func _tile(index: int) -> AtlasTexture:
	var atlas := AtlasTexture.new()
	atlas.atlas = SHEET
	atlas.region = Rect2((index % COLUMNS) * TILE, (index / COLUMNS) * TILE, TILE, TILE)
	return atlas


func _label(size: int, color: Color) -> Label:
	var label := Label.new()
	label.add_theme_font_override("font", _bold)
	label.add_theme_font_size_override("font_size", size)
	label.add_theme_color_override("font_color", color)
	label.add_theme_color_override("font_outline_color", Color(0.1, 0.07, 0.06))
	label.add_theme_constant_override("outline_size", 6)
	return label


func _build_room() -> void:
	var scale_by: float = 6.0
	var step: float = TILE * scale_by
	for row: int in 8:
		for column: int in 14:
			var sprite := Sprite2D.new()
			sprite.texture = _tile(WALL_TILE if row < 2 else FLOOR_TILES[(column * 3 + row * 5) % FLOOR_TILES.size()])
			sprite.centered = false
			sprite.scale = Vector2(scale_by, scale_by)
			sprite.position = Vector2(column * step - 32.0, row * step - 24.0)
			add_child(sprite)
	for column: int in [2, 6, 10]:
		var banner := Sprite2D.new()
		banner.texture = _tile(BANNER_TILE)
		banner.centered = false
		banner.scale = Vector2(scale_by, scale_by)
		banner.position = Vector2(column * step + 16.0, 0.5 * step - 24.0)
		add_child(banner)
	var shade := ColorRect.new()
	shade.color = Color(0.08, 0.05, 0.1, 0.25)
	shade.size = Vector2(1280, 720)
	shade.mouse_filter = Control.MOUSE_FILTER_IGNORE
	add_child(shade)


func _build_fighter(tile: int, at: Vector2, scale_by: float, bar_color: Color) -> Dictionary:
	var shadow := ColorRect.new()
	shadow.color = Color(0, 0, 0, 0.28)
	shadow.size = Vector2(TILE * scale_by * 0.7, 18.0)
	shadow.position = at + Vector2(-shadow.size.x / 2.0, TILE * scale_by / 2.0 - 14.0)
	add_child(shadow)
	var sprite := Sprite2D.new()
	sprite.texture = _tile(tile)
	sprite.scale = Vector2(scale_by, scale_by)
	sprite.position = at
	add_child(sprite)
	var back := ColorRect.new()
	back.color = Color(0.1, 0.07, 0.06, 0.9)
	add_child(back)
	var fill := ColorRect.new()
	fill.color = bar_color
	add_child(fill)
	var label := _label(26, Color(1, 0.97, 0.88))
	label.size = Vector2(560, 40)
	label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	add_child(label)
	return {
		"sprite": sprite, "home": at, "height": TILE * scale_by, "bar_back": back, "bar_fill": fill, "label": label,
		"health": -1.0, "shown_max": 0.0, "wait": 0.8 if tile == KNIGHT_TILE else 1.4, "down": 0.0,
	}


func _build_dialogue_box() -> void:
	var edge := ColorRect.new()
	edge.color = Color(0.95, 0.71, 0.2)
	edge.position = Vector2(56, 548)
	edge.size = Vector2(1168, 148)
	add_child(edge)
	var box := ColorRect.new()
	box.color = Color(0.12, 0.09, 0.1, 0.96)
	box.position = Vector2(60, 552)
	box.size = Vector2(1160, 140)
	add_child(box)
	speaker_label = _label(26, Color(0.95, 0.71, 0.2))
	speaker_label.position = Vector2(88, 560)
	add_child(speaker_label)
	line_label = _label(32, Color(1, 0.97, 0.88))
	line_label.position = Vector2(88, 604)
	line_label.size = Vector2(1104, 84)
	line_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	add_child(line_label)
