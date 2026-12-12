export const samples = {
  json: '{\n  "slime": { "health": 30, "speed": 1.5 },\n  "bat": { "health": 12, "tags": ["flying", null, true] }\n}\n',
  javascript: 'export function hit(enemy, amount = 1) {\n  enemy.health -= amount;\n  return enemy.health <= 0 ? "dead" : `hp ${enemy.health}`;\n}\n',
  yaml: 'enemies:\n  - name: slime\n    health: 30\n  - name: bat\n    health: 12\n',
  gdscript: 'extends Node\n\n@export var health: int = 30\n\nfunc hit(amount: int) -> void:\n\thealth -= amount\n\tif health <= 0:\n\t\tqueue_free()\n',
};

export const broken = {
  json: '{ "slime": { "health": 30, }\n',
  // Missing colon after the signature: Godot rejects this, the grammar does not.
  gdscript: 'func hit(amount: int) -> void\n\thealth -= amount\n',
};

export const dialogue = '~ start\n# A comment\nNathan: Hello [wave]there[/wave], {{player_name}}!\nCoco: Pick one.\n- First choice => first\n- Second choice [if has_key] => END\nif met_before:\n\tNathan: Good to see you again. [ID:GREET2]\ndo score += 1\n=> END\n';
