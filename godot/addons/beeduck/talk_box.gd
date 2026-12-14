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

## Emitted when the conversation is over and the box has hidden itself.
signal finished

var run: BeeDuckTalkRun

var _panel: PanelContainer
var _speaker: Label
var _text: Label
var _choices: VBoxContainer
var _hint: Label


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
	_text = Label.new()
	_text.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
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
	run.line_shown.connect(_show)
	run.line_changed.connect(_show)
	run.waiting_changed.connect(_on_waiting)
	run.ended.connect(_on_ended.bind(run))
	visible = true
	run.begin()


func _show(line: Dictionary) -> void:
	_speaker.text = line["speaker"]
	_speaker.visible = line["speaker"] != ""
	_text.text = line["text"]
	_text.visible = line["text"] != ""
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
	_hint.text = "" if not line["choices"].is_empty() else "▼"
	_panel.visible = true


## While a $> line is busy (a camera move, say), the box steps aside.
func _on_waiting(waiting: bool) -> void:
	_panel.visible = not waiting


func _on_ended(_reason: String, ended_run: BeeDuckTalkRun) -> void:
	if ended_run != run:
		return
	visible = false
	finished.emit()


func _on_panel_input(event: InputEvent) -> void:
	if event is InputEventMouseButton and event.pressed and event.button_index == MOUSE_BUTTON_LEFT and run != null:
		run.advance()


func _unhandled_input(event: InputEvent) -> void:
	if not visible or run == null or run.finished or not event.is_action_pressed("ui_accept"):
		return
	if run.advance():
		get_viewport().set_input_as_handled()
