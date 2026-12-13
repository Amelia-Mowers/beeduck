extends Node
## Used by test/godot.test.ts: asks for a value the way a game does and prints
## what BeeDuck says about why it is not there. EXPLAIN_PATH and EXPLAIN_KEY
## name what to ask for.

func _ready() -> void:
	var path: String = OS.get_environment("EXPLAIN_PATH")
	var key: String = OS.get_environment("EXPLAIN_KEY")
	var value: Variant = BeeDuck.open(path).get(key) if key != "" else BeeDuck.get_text(path)
	print("BD|", JSON.stringify({ "source": BeeDuck.source, "found": value != null and str(value) != "", "text": BeeDuck.explain(path, key) }))
	get_tree().quit()
