extends Node
## Used by test/godot.test.ts: runs the shared schema cases through the game's
## checker and prints what it said about each.

const Schema := preload("res://addons/beeduck/schema.gd")


func _ready() -> void:
	var cases: Array = JSON.parse_string(FileAccess.get_file_as_string(OS.get_environment("SCHEMA_CASES")))
	var results: Array = []
	for case: Dictionary in cases:
		var value: Variant
		if case.has("csv"):
			value = get_node("/root/BeeDuck")._csv_rows(case["csv"])
		else:
			value = JSON.parse_string(case["json"])
		results.append(Array(Schema.problems(value, case["schema"], case.has("csv"))))
	print("BD|", JSON.stringify(results))
	get_tree().quit()
