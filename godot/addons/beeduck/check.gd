extends Node
## Checks the project's newest content once and quits, for a build machine:
##
##     godot --headless --path . res://addons/beeduck/check.tscn
##
## The read token comes from the BEEDUCK_TOKEN environment variable, since the
## saved token file is never committed. The exit code says how it went:
## 0 every file is good, 1 some file has a problem, 2 no check could be made.
##
## Rules your game adds with BeeDuck.add_check() count only if they are added
## by an autoload, which runs before this scene. If yours are added by a
## scene, call BeeDuck.check_all() from a scene of your own instead.


func _ready() -> void:
	var result: Dictionary = await BeeDuck.check_all()
	# On GitHub Actions, a line in this shape puts the problem on the file in the run's summary.
	var annotate: bool = OS.get_environment("GITHUB_ACTIONS") == "true"
	if result["error"] != "":
		print("BeeDuck check could not run: ", result["error"])
		if annotate:
			print("::error title=BeeDuck check could not run::", _escaped(result["error"]))
		get_tree().quit(2)
		return
	var bad: int = 0
	for file: Dictionary in result["files"]:
		if file["ok"]:
			continue
		bad += 1
		for diagnostic: Dictionary in file["diagnostics"]:
			var line: int = int(diagnostic["range"]["start"]["line"]) + 1
			print("%s:%d: %s" % [file["path"], line, diagnostic["message"]])
			if annotate:
				print("::error title=%s (version %d),line=%d::%s" % [_escaped(file["path"]), result["version"], line, _escaped(diagnostic["message"])])
	var checked: int = (result["files"] as Array).size()
	print("BeeDuck check: version %d, %d of %d checked files good%s." % [
		result["version"], checked - bad, checked,
		"" if result["reported"] else "; the result was not reported to the server"])
	get_tree().quit(1 if bad > 0 else 0)


## GitHub reads % and line ends in a message as commands of its own.
func _escaped(text: String) -> String:
	return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
