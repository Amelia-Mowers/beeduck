extends Logger
## Catches what Godot says while a script is compiled, so a script from the
## project that does not compile can be reported with its line and message.
## Godot calls a logger from any thread, so the list is kept behind a lock.

var _lock := Mutex.new()
var _caught: Array = []


func _log_error(function: String, _file: String, line: int, code: String, rationale: String, _editor_notify: bool, error_type: int, _script_backtraces: Array) -> void:
	# Only what the compiler says; other errors of that moment belong to whoever caused them.
	if error_type != ERROR_TYPE_SCRIPT or function != "GDScript::reload":
		return
	var message: String = (rationale if rationale != "" else code).trim_prefix("Parse Error: ")
	_lock.lock()
	_caught.append({ "line": maxi(0, line - 1), "message": message })
	_lock.unlock()


## What was caught since the last call, as [{ line, message }] with lines counted from 0.
func take() -> Array:
	_lock.lock()
	var found: Array = _caught
	_caught = []
	_lock.unlock()
	return found
