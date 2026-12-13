extends Node
## Used by test/godot.test.ts: prints what the addon decides about sending a
## token approved for one server to another, for a list of cases.

const Credentials := preload("res://addons/beeduck/credentials.gd")


func _ready() -> void:
	var cases: Array = JSON.parse_string(OS.get_environment("CREDENTIAL_CASES"))
	var results: Array = []
	for case: Array in cases:
		results.append(Credentials.refusal(case[0], case[1]))
	var parsed: Dictionary = Credentials.parse(OS.get_environment("CREDENTIAL_FILE"))
	print("BD|", JSON.stringify({ "results": results, "parsed": parsed, "composed": Credentials.compose(" bd_a_b ", "HTTPS://Example.com:443/") }))
	get_tree().quit()
