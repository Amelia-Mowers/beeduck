// Where the editor and the game sit on the filmed screen, shared by the takes
// (which put the windows there) and the edit (which cuts them out).
export const DESKTOP = { editor: { x: 0, y: 0, width: 1260, height: 900 }, game: { x: 1280, y: 90, width: 1280, height: 720 } };
export const PHONE = { editor: { x: 0, y: 0, width: 780, height: 1600 }, game: { x: 880, y: 440, width: 1280, height: 720 } };
/** Two people's editors side by side, for the take that shows them working in one file. */
export const PAIR = { editor: DESKTOP.editor, second: { x: 1280, y: 0, width: 1260, height: 900 } };
