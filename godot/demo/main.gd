extends Control
## Shows live data read through property syntax, and a file's raw text. Run it,
## change a number in data/enemies.json in the web editor, and watch it update.

var enemies: BeeDuckData = BeeDuck.open("data/enemies.json")
var items: BeeDuckData = BeeDuck.open("data/items.csv")

@onready var lines: Label = $Lines


func _process(_delta: float) -> void:
	# Reading at the point of use needs no signals: the values are always current.
	var text: String = "Slime health: %s   speed: %s\n" % [enemies.slime.health, enemies.slime.speed]
	text += "Sword damage: %s\n\n" % [items.sword.damage]
	text += "dialogue/intro.dialogue (raw text):\n" + BeeDuck.get_text("dialogue/intro.dialogue")
	lines.text = text
