extends CanvasLayer
## A plain dialogue box for a [BeeDuckTalkRun], to get a conversation on screen
## before the game has a box of its own. Copy it and change it, or write your
## own: a box only listens to the run's signals and calls advance() and choose().
##
## [codeblock]
## var box := preload("res://addons/beeduck/talk_box.gd").new()
## add_child(box)
## box.play(BeeDuck.open_dialogue("dialogue/gate.bdtalk").start("gate", { "guard": $Guard }))
## [/codeblock]
## Space, Enter or a click goes on to the next line; choices are buttons.
##
## The text is BBCode and appears letter by letter. Two tags in the middle of
## a line are the box's own: [code][#wait=0.5][/code] pauses there for that many seconds, and
## [code][#speed=0.5][/code] writes what follows at half speed ([code][#speed][/code] is back to normal).
## Every other mid-line tag is handed to the game with [signal mark_reached].

## Emitted when the conversation is over and the box has hidden itself.
signal finished
## The writing reached a tag in the middle of the line: [code]{ "at", "name", "value" }[/code].
signal mark_reached(mark: Dictionary)

var run: BeeDuckTalkRun
## How fast a line is written. 0 shows each line all at once.
var letters_per_second: float = 40.0

var _panel: PanelContainer
var _speaker: Label
var _text: RichTextLabel
var _choices: VBoxContainer
var _hint: Label
var _has_choices: bool = false
var _writing: bool = false
var _written: float = 0.0
var _speed: float = 1.0
var _pause: float = 0.0
var _stops: Array = []  # [letters before it, mark], in the order written


func _init() -> void:
	layer = 50
	visible = false
	_panel = PanelContainer.new()
	_panel.set_anchors_preset(Control.PRESET_BOTTOM_WIDE)
	_panel.grow_vertical = Control.GROW_DIRECTION_BEGIN
	_panel.offset_left = 24
	_panel.offset_right = -24
	_panel.offset_bottom = -24
	_panel.gui_input.connect(_on_panel_input)
	add_child(_panel)
	var margin := MarginContainer.new()
	for side: String in ["left", "right", "top", "bottom"]:
		margin.add_theme_constant_override("margin_" + side, 16)
	_panel.add_child(margin)
	var column := VBoxContainer.new()
	column.add_theme_constant_override("separation", 8)
	margin.add_child(column)
	_speaker = Label.new()
	_speaker.add_theme_font_size_override("font_size", 14)
	_speaker.modulate = Color(1, 1, 1, 0.7)
	column.add_child(_speaker)
	_text = RichTextLabel.new()
	_text.bbcode_enabled = true
	_text.fit_content = true
	_text.scroll_active = false
	_text.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_text.custom_minimum_size = Vector2(0, 48)
	column.add_child(_text)
	_choices = VBoxContainer.new()
	column.add_child(_choices)
	_hint = Label.new()
	_hint.horizontal_alignment = HORIZONTAL_ALIGNMENT_RIGHT
	_hint.modulate = Color(1, 1, 1, 0.5)
	column.add_child(_hint)


## Show a conversation, from its first line to its end.
func play(conversation: BeeDuckTalkRun) -> void:
	if run != null and not run.finished:
		run.stop()
	run = conversation
	run.line_shown.connect(_show.bind(true))
	run.line_changed.connect(_show.bind(false))
	run.waiting_changed.connect(_on_waiting)
	run.ended.connect(_on_ended.bind(run))
	visible = true
	run.begin()


## Show a line. A new line is written letter by letter; one edited while on screen is shown whole.
func _show(line: Dictionary, write: bool) -> void:
	_speaker.text = line["speaker"]
	_speaker.visible = line["speaker"] != ""
	# The text goes in piece by piece, so the label itself says how many letters come before each mark.
	_text.clear()
	_stops = []
	var from: int = 0
	for mark: Dictionary in line["marks"]:
		_text.append_text(line["text"].substr(from, mark["at"] - from))
		from = mark["at"]
		_stops.append([_text.get_parsed_text().length(), mark])
	_text.append_text(line["text"].substr(from))
	_text.visible = line["text"] != ""
	_has_choices = not line["choices"].is_empty()
	_speed = float(line["properties"]["speed"]) if line["properties"].get("speed") is String else 1.0
	_pause = 0.0
	_written = 0.0
	_writing = write and letters_per_second > 0.0 and line["text"] != ""
	_text.visible_characters = 0 if _writing else -1
	for old: Node in _choices.get_children():
		_choices.remove_child(old)
		old.queue_free()
	for choice: Dictionary in line["choices"]:
		var button := Button.new()
		button.text = choice["text"]
		button.alignment = HORIZONTAL_ALIGNMENT_LEFT
		button.disabled = not choice["allowed"]
		button.pressed.connect(func() -> void: run.choose(choice["key"]))
		_choices.add_child(button)
	for button: Button in _choices.get_children():
		if not button.disabled:
			button.grab_focus.call_deferred()
			break
	_panel.visible = true
	if not _writing:
		_stops = [] if not write else _stops
		_finish()
	else:
		_choices.visible = false
		_hint.text = ""


func _process(delta: float) -> void:
	if not _writing or not _panel.visible:
		return
	if _pause > 0.0:
		_pause -= delta
		return
	_written += letters_per_second * _speed * delta
	while not _stops.is_empty() and _stops[0][0] <= int(_written):
		var stop: Array = _stops.pop_front()
		_written = stop[0]
		_reach(stop[1])
		if _pause > 0.0:
			break
	_text.visible_characters = int(_written)
	if _stops.is_empty() and int(_written) >= _text.get_parsed_text().length():
		_finish()


func _reach(mark: Dictionary) -> void:
	match mark["name"]:
		"wait":
			_pause = float(mark["value"]) if mark["value"] is String else 0.0
		"speed":
			_speed = maxf(float(mark["value"]), 0.01) if mark["value"] is String else 1.0
	mark_reached.emit(mark)


## The whole line is on screen: any marks not reached yet are reached now, without their waits.
func _finish() -> void:
	_writing = false
	for stop: Array in _stops:
		_reach(stop[1])
	_stops = []
	_pause = 0.0
	_text.visible_characters = -1
	_choices.visible = true
	_hint.text = "" if _has_choices else "▼"


## The player pressed on: a line still being written is shown whole first.
func _go_on() -> bool:
	if _writing:
		_finish()
		return true
	return run.advance()


## While a $> line is busy (a camera move, say), the box steps aside.
func _on_waiting(waiting: bool) -> void:
	_panel.visible = not waiting


func _on_ended(_reason: String, ended_run: BeeDuckTalkRun) -> void:
	if ended_run != run:
		return
	visible = false
	finished.emit()


func _on_panel_input(event: InputEvent) -> void:
	if event is InputEventMouseButton and event.pressed and event.button_index == MOUSE_BUTTON_LEFT and run != null and not run.finished:
		_go_on()


func _unhandled_input(event: InputEvent) -> void:
	if not visible or run == null or run.finished or not event.is_action_pressed("ui_accept"):
		return
	if _go_on():
		get_viewport().set_input_as_handled()
