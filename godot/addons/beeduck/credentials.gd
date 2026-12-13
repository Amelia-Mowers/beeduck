extends RefCounted
## Which server a read token may be sent to.
##
## beeduck.json is committed with the game, so anyone who can change the repo
## can change the server it names. The token is this computer's own secret.
## So the token file records the server its owner approved, and the token is
## sent there and nowhere else, whatever the config says.
##
## The token file (.beeduck-token, never committed) holds the token on a line
## of its own and "server <address>" on another. A file with no server line is
## for the public server.

const DEFAULT_SERVER := "https://beeduck.app"


## { "token", "server" } from the text of a token file.
static func parse(text: String) -> Dictionary:
	var token: String = ""
	var server: String = ""
	var scripts: String = ""
	for raw: String in text.split("\n"):
		var line: String = raw.strip_edges()
		if line.begins_with("server "):
			server = line.substr(7).strip_edges()
		elif line.begins_with("scripts "):
			scripts = line.substr(8).strip_edges()
		elif line != "" and token == "":
			token = line
	return { "token": token, "server": server if server != "" else DEFAULT_SERVER, "scripts": scripts }


## The text of a token file for this token and the server approved for it.
## `scripts` is the id of the project whose scripts may run in the game on
## this computer, or "" for none: see [method BeeDuck.load_script].
static func compose(token: String, server: String, scripts: String = "") -> String:
	var text: String = "%s\nserver %s\n" % [token.strip_edges(), origin(server)]
	if scripts.strip_edges() != "":
		text += "scripts %s\n" % scripts.strip_edges()
	return text


## The address as scheme, host and port in one fixed spelling, or "" when it is
## not a plain server address (a path, a user name or anything else in it).
static func origin(address: String) -> String:
	var value: String = address.strip_edges().to_lower().trim_suffix("/")
	var found: RegExMatch = RegEx.create_from_string("^(https?)://(\\[[0-9a-f:]+\\]|[a-z0-9.-]+)(?::(\\d+))?$").search(value)
	if found == null:
		return ""
	var port: String = found.get_string(3)
	if (found.get_string(1) == "https" and port == "443") or (found.get_string(1) == "http" and port == "80"):
		port = ""
	return "%s://%s%s" % [found.get_string(1), found.get_string(2), (":" + port) if port != "" else ""]


## True when what is sent to this address is encrypted, or never leaves this computer.
static func is_private(address: String) -> bool:
	var value: String = origin(address)
	if value.begins_with("https://"):
		return true
	for local: String in ["http://127.0.0.1", "http://localhost", "http://[::1]"]:
		if value == local or value.begins_with(local + ":"):
			return true
	return false


## "" when a token approved for `approved` may be sent to `server`; otherwise why not.
static func refusal(server: String, approved: String) -> String:
	if origin(server) == "":
		return "\"%s\" is not a server address. It should look like https://beeduck.app." % server
	if not is_private(server):
		return "The server %s is not HTTPS. A read token is only sent encrypted, or to this computer (127.0.0.1 or localhost)." % origin(server)
	if origin(server) != origin(approved):
		return "This project's settings name the server %s, but the read token on this computer was approved for %s, so it was not sent." % [origin(server), origin(approved)]
	return ""
