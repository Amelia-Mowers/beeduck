extends Node
## Runs quick tests 1-3 from the BeeDuck design notes and prints the findings.
## Run: godot --headless --path spikes/godot

const BASE := """~ start
Nathan: First line.
Nathan: Second line.
Coco: Third line.
=> END
"""

# Same script with one line inserted above "Second line".
const EDITED := """~ start
Nathan: First line.
Nathan: A brand new line.
Nathan: Second line.
Coco: Third line.
=> END
"""

const BASE_STATIC := """~ start
Nathan: First line. [ID:L1]
Nathan: Second line. [ID:L2]
Coco: Third line. [ID:L3]
=> END
"""

const EDITED_STATIC := """~ start
Nathan: First line. [ID:L1]
Nathan: A brand new line. [ID:L4]
Nathan: Second line, reworded. [ID:L2]
Coco: Third line. [ID:L3]
=> END
"""

const BROKEN := """~ start
Nathan: This jumps nowhere.
=> missing_cue
	Nathan: Bad indent.
"""


func _ready() -> void:
	await test_1_line_ids()
	test_2_headless_compiler()
	test_3_relay_typing()
	get_tree().quit()


func id_of(result: DMCompilerResult, text: String) -> String:
	for id: String in result.lines:
		if result.lines[id].get(&"text", "") == text:
			return id
	return "<none>"


func test_1_line_ids() -> void:
	print("\n=== Test 1: Dialogue Manager line IDs ===")
	var a: DMCompilerResult = DMCompiler.compile_string(BASE, "")
	var b: DMCompilerResult = DMCompiler.compile_string(EDITED, "")
	print("errors: base=%d edited=%d" % [a.errors.size(), b.errors.size()])
	for text: String in ["First line.", "Second line.", "Third line."]:
		print("  %-14s id before=%s after=%s" % [text, id_of(a, text), id_of(b, text)])

	# Resume by raw ID across a reload: where does the old ID land?
	var res_a: Resource = DialogueManager.create_resource_from_text(BASE)
	var res_b: Resource = DialogueManager.create_resource_from_text(EDITED)
	var old_id: String = id_of(a, "Second line.")
	var before: DialogueLine = await DialogueManager.get_next_dialogue_line(res_a, old_id)
	var after: DialogueLine = await DialogueManager.get_next_dialogue_line(res_b, old_id)
	print("  resume at raw id %s: before='%s' after reload='%s'" % [old_id, before.text, after.text])

	# Static IDs: [ID:...] tags, resolved through static_id_to_line_id().
	var sa: Resource = DialogueManager.create_resource_from_text(BASE_STATIC)
	var sb: Resource = DialogueManager.create_resource_from_text(EDITED_STATIC)
	var id_a: String = DialogueManager.static_id_to_line_id(sa, "L2")
	var id_b: String = DialogueManager.static_id_to_line_id(sb, "L2")
	var line_a: DialogueLine = await DialogueManager.get_next_dialogue_line(sa, id_a)
	var line_b: DialogueLine = await DialogueManager.get_next_dialogue_line(sb, id_b)
	print("  static L2: raw id %s -> %s; before='%s' after reload='%s'" % [id_a, id_b, line_a.text, line_b.text])
	var next_b: DialogueLine = await DialogueManager.get_next_dialogue_line(sb, line_b.next_id)
	print("  continuing after resumed line: '%s'" % [next_b.text])
	print("  deleted static id lookup returns: '%s'" % [DialogueManager.static_id_to_line_id(sa, "L4")])


func test_2_headless_compiler() -> void:
	print("\n=== Test 2: compiler in headless Godot ===")
	print("headless display: %s" % [DisplayServer.get_name()])
	var good: DMCompilerResult = DMCompiler.compile_string(BASE, "")
	print("valid script: %d errors, %d lines, cues=%s" % [good.errors.size(), good.lines.size(), good.cues.keys()])
	var bad: DMCompilerResult = DMCompiler.compile_string(BROKEN, "")
	var diagnostics: Array = []
	for error: DMError in bad.errors:
		diagnostics.append({
			range = { start = { line = error.line_number, character = error.column_number } },
			severity = 1,
			code = error.error,
			message = DMConstants.get_error_message(error.error),
		})
	print("broken script: %d errors as LSP-style diagnostics:" % [bad.errors.size()])
	print(JSON.stringify(diagnostics, "  "))

	var big: String = "~ start\n"
	for i: int in 2000:
		big += "Nathan: Line number %d with [wave]some bbcode[/wave] and {{1 + %d}}.\n" % [i, i]
	big += "=> END\n"
	var started: int = Time.get_ticks_usec()
	var big_result: DMCompilerResult = DMCompiler.compile_string(big, "")
	print("2000-line script: %d errors, %.1f ms" % [big_result.errors.size(), (Time.get_ticks_usec() - started) / 1000.0])


func try_script(label: String, body: String) -> void:
	var script: GDScript = GDScript.new()
	script.source_code = "extends RefCounted\n\nfunc run() -> Variant:\n" + body
	var err: Error = script.reload()
	if err != OK:
		print("  %-46s PARSE ERROR (%s)" % [label, error_string(err)])
		return
	var value: Variant = script.new().run()
	print("  %-46s ok -> %s" % [label, value])


func test_3_relay_typing() -> void:
	print("\n=== Test 3: dynamic properties on the relay resource ===")
	RelayResource.live_data = { "enemies/slime": { "health": 30, "speed": 1.5 } }
	var setup: String = "\tvar r := RelayResource.new()\n\tr.path = \"enemies/slime\"\n"
	try_script("typed var, r.health", setup + "\treturn r.health\n")
	try_script("typed var, r.get(\"health\")", setup + "\treturn r.get(\"health\")\n")
	try_script("typed var, r[\"health\"]", setup + "\treturn r[\"health\"]\n")
	try_script("untyped var, r.health",
		"\tvar r = RelayResource.new()\n\tr.path = \"enemies/slime\"\n\treturn r.health\n")
	try_script("Resource-typed var, r.health",
		"\tvar r: Resource = RelayResource.new()\n\tr.path = \"enemies/slime\"\n\treturn r.health\n")
	try_script("typed var, r.health into typed int",
		setup + "\tvar h: int = r.health\n\treturn h\n")
	# Hot update: the same resource instance sees new data with no signal.
	var r := RelayResource.new()
	r.path = "enemies/slime"
	var before: Variant = r.get("health")
	RelayResource.live_data["enemies/slime"]["health"] = 99
	print("  hot update through one instance: %s -> %s" % [before, r.get("health")])
	print("  missing key returns: %s" % [r.get("nope")])
