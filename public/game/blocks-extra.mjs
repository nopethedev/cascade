/* 250 Game Studio preset blocks.
 *
 * Each entry is a real visual-script node with tuned configuration, so every
 * preset runs through the existing interpreter instead of a parallel path.
 * The node keeps its preset type for the palette and block view; its config
 * carries `__base` (the operation it maps to) and `__config` (the tuned
 * defaults), which the runtime applies before dispatch.
 */

const slug = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const ROWS = [];
const add = (suffix, title, category, base, config = {}, extra = {}) => {
  ROWS.push({ suffix, title, category, base, config, ...extra });
};

/* ------------------------------------------------------------- movement */
const DIRS = [
  ['Up', 0, -1], ['Down', 0, 1], ['Left', -1, 0], ['Right', 1, 0],
  ['Up Left', -0.707, -0.707], ['Up Right', 0.707, -0.707],
  ['Down Left', -0.707, 0.707], ['Down Right', 0.707, 0.707],
];
const SPEEDS = [['Walk', 120], ['Run', 260], ['Sprint', 420], ['Dash', 640]];
for (const [dir, dx, dy] of DIRS) {
  for (const [speed, value] of SPEEDS) {
    add(`move-${slug(speed)}-${slug(dir)}`, `${speed} ${dir}`, 'Movement', 'action.setVelocity', {
      x: Math.round(dx * value), y: Math.round(dy * value),
    });
  }
}

const IMPULSES = [
  ['Jump Small', -240], ['Jump Normal', -360], ['Jump High', -500], ['Jump Super', -660], ['Jump Mega', -820],
  ['Double Jump', -420], ['Wall Jump Left', -300], ['Wall Jump Right', 300], ['Bounce Pad', -560],
];
for (const [name, y] of IMPULSES) {
  const config = name === 'Wall Jump Left' ? { x: -260, y } : name === 'Wall Jump Right' ? { x: 260, y } : { x: 0, y };
  add(`impulse-${slug(name)}`, name, 'Physics', 'action.applyImpulse', config);
}
for (const strength of [['Light', 120], ['Medium', 260], ['Heavy', 460]]) {
  add(`knockback-left-${slug(strength[0])}`, `Knockback Left (${strength[0]})`, 'Physics', 'action.applyImpulse', { x: -strength[1], y: -80 });
  add(`knockback-right-${slug(strength[0])}`, `Knockback Right (${strength[0]})`, 'Physics', 'action.applyImpulse', { x: strength[1], y: -80 });
  add(`knockback-up-${slug(strength[0])}`, `Knockback Up (${strength[0]})`, 'Physics', 'action.applyImpulse', { x: 0, y: -strength[1] });
  add(`knockback-down-${slug(strength[0])}`, `Knockback Down (${strength[0]})`, 'Physics', 'action.applyImpulse', { x: 0, y: strength[1] });
}

for (const [dir, dx, dy] of [['Up', 0, -1], ['Down', 0, 1], ['Left', -1, 0], ['Right', 1, 0]]) {
  for (const distance of [8, 32, 96]) {
    add(`nudge-${slug(dir)}-${distance}`, `Nudge ${dir} ${distance}px`, 'Transform', 'action.translate', { x: dx * distance, y: dy * distance });
  }
}

const TELEPORTS = [
  ['Origin', 0, 0], ['Up 100', 0, -100], ['Down 100', 0, 100], ['Left 100', -100, 0], ['Right 100', 100, 0],
  ['Up 400', 0, -400], ['Down 400', 0, 400], ['Left 400', -400, 0], ['Right 400', 400, 0], ['Spawn Point', 64, 64],
];
for (const [name, x, y] of TELEPORTS) add(`teleport-${slug(name)}`, `Teleport ${name}`, 'Transform', 'action.setPosition', { x, y });

const GRAVITY = [
  ['Zero Gravity', 0], ['Moon Gravity', 0.2], ['Low Gravity', 0.5], ['Normal Gravity', 1], ['High Gravity', 1.5],
  ['Heavy Gravity', 2], ['Crushing Gravity', 3], ['Float', 0.1], ['Fall Fast', 2.5], ['Inverted Gravity', -1],
];
for (const [name, value] of GRAVITY) add(`gravity-${slug(name)}`, name, 'Physics', 'action.setGravityScale', { value });

const ROTATIONS = [
  ['Face Right', 0], ['Face Left', 180], ['Face Up', -90], ['Face Down', 90],
  ['Spin 90', 90], ['Spin 180', 180], ['Spin 270', 270], ['Spin 360', 360], ['Tilt Left', -15], ['Tilt Right', 15],
];
for (const [name, value] of ROTATIONS) add(`rotate-${slug(name)}`, name, 'Transform', 'action.setRotation', { value });

const SCALES = [
  ['Scale Reset', 1, 1], ['Tiny Scale', 0.25, 0.25], ['Small Scale', 0.5, 0.5], ['Large Scale', 1.5, 1.5], ['Huge Scale', 2.5, 2.5],
  ['Squash', 1.3, 0.7], ['Stretch', 0.7, 1.3], ['Wide', 1.6, 1], ['Tall', 1, 1.6], ['Flip Sprite', -1, 1],
];
for (const [name, x, y] of SCALES) add(`scale-${slug(name)}`, name, 'Transform', 'action.setScale', { x, y });

/* ----------------------------------------------------------------- camera */
for (const [name, intensity, duration] of [
  ['Shake Tiny', 2, 0.15], ['Shake Small', 5, 0.25], ['Shake Medium', 9, 0.35], ['Shake Large', 14, 0.5],
  ['Shake Huge', 22, 0.7], ['Earthquake', 36, 1.6],
]) add(`camera-${slug(name)}`, name, 'Camera', 'action.cameraShake', { intensity, duration });
for (const zoom of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3]) {
  add(`camera-zoom-${String(zoom).replace('.', '-')}`, `Camera Zoom ${zoom}×`, 'Camera', 'action.cameraZoom', { value: zoom });
}
add('camera-follow-self', 'Follow This Entity', 'Camera', 'action.cameraFollow', {});
add('camera-follow-player', 'Follow Player', 'Camera', 'action.cameraFollow', { entityId: 'Player' });
add('camera-follow-boss', 'Follow Boss', 'Camera', 'action.cameraFollow', { entityId: 'Boss' });
for (const [name, x, y, w, h] of [
  ['Camera Bounds Small', 0, 0, 1280, 720], ['Camera Bounds Room', 0, 0, 1920, 1080],
  ['Camera Bounds Wide', 0, 0, 3200, 1080], ['Camera Bounds Tall', 0, 0, 1280, 2400],
]) add(`camera-${slug(name)}`, name, 'Camera', 'action.setCameraBounds', { x, y, w, h });
add('camera-reset-zoom', 'Reset Camera Zoom', 'Camera', 'action.cameraZoom', { value: 1 });

/* ------------------------------------------------------------------ audio */
for (const [name, volume] of [['10%', 0.1], ['25%', 0.25], ['50%', 0.5], ['75%', 0.75], ['100%', 1]]) {
  add(`sfx-volume-${slug(name)}`, `Play SFX at ${name}`, 'Audio', 'action.playSound', { assetId: '', volume, loop: false });
}
add('sfx-loop', 'Loop Sound Effect', 'Audio', 'action.playSound', { assetId: '', volume: 0.6, loop: true });
add('music-calm', 'Play Calm Music', 'Audio', 'action.playMusic', { assetId: '' });
add('music-action', 'Play Action Music', 'Audio', 'action.playMusic', { assetId: '' });
add('music-boss', 'Play Boss Music', 'Audio', 'action.playMusic', { assetId: '' });
add('fade-in-fast', 'Fade Audio In (0.5s)', 'Audio', 'action.fadeAudio', { value: 1, duration: 0.5 });
add('fade-in-slow', 'Fade Audio In (2s)', 'Audio', 'action.fadeAudio', { value: 1, duration: 2 });
add('fade-out-fast', 'Fade Audio Out (0.5s)', 'Audio', 'action.fadeAudio', { value: 0, duration: 0.5 });
add('fade-out-slow', 'Fade Audio Out (2s)', 'Audio', 'action.fadeAudio', { value: 0, duration: 2 });
add('audio-mute', 'Mute Audio', 'Audio', 'action.setVolume', { value: 0 });
add('audio-full', 'Full Volume', 'Audio', 'action.setVolume', { value: 1 });
add('pitch-low', 'Low Pitch', 'Audio', 'action.setPitch', { value: 0.5 });
add('pitch-high', 'High Pitch', 'Audio', 'action.setPitch', { value: 1.5 });
add('stop-sfx', 'Stop Sound Effect', 'Audio', 'action.stopSound', { assetId: '' });

/* -------------------------------------------------------------------- UI */
add('ui-show', 'Show UI', 'UI', 'action.showUI', {});
add('ui-hide', 'Hide UI', 'UI', 'action.hideUI', {});
add('ui-text-start', 'UI Text: Get Ready', 'UI', 'action.setUIText', { text: 'Get Ready!' });
add('ui-text-win', 'UI Text: You Win', 'UI', 'action.setUIText', { text: 'You win!' });
add('ui-text-lose', 'UI Text: Game Over', 'UI', 'action.setUIText', { text: 'Game over' });
add('ui-text-score', 'UI Text: Score', 'UI', 'action.setUIText', { text: 'Score: 0' });
add('ui-bind-score', 'Bind UI to Score', 'UI', 'action.setUIBinding', { binding: 'score', prefix: 'Score: ' });
add('ui-bind-lives', 'Bind UI to Lives', 'UI', 'action.setUIBinding', { binding: 'lives', prefix: 'Lives: ' });
add('ui-bind-timer', 'Bind UI to Timer', 'UI', 'action.setUIBinding', { binding: 'timer', prefix: 'Time: ' });
add('ui-bind-ammo', 'Bind UI to Ammo', 'UI', 'action.setUIBinding', { binding: 'ammo', prefix: 'Ammo: ' });
for (const value of [0, 25, 50, 75, 100]) add(`ui-value-${value}`, `UI Bar ${value}%`, 'UI', 'action.setUIValue', { value });
add('ui-text-paused', 'UI Text: Paused', 'UI', 'action.setUIText', { text: 'Paused' });
add('ui-text-level', 'UI Text: Level Complete', 'UI', 'action.setUIText', { text: 'Level complete!' });

/* ----------------------------------------------------------------- spawn */
for (const [name, prefabId, x, y] of [
  ['Spawn Enemy Left', 'Enemy', -160, -32], ['Spawn Enemy Right', 'Enemy', 160, -32],
  ['Spawn Enemy Above', 'Enemy', 0, -180], ['Spawn Coin', 'Coin', 0, -48],
  ['Spawn Coin Above', 'Coin', 0, -120], ['Spawn Bullet Left', 'Bullet', -24, 0],
  ['Spawn Bullet Right', 'Bullet', 24, 0], ['Spawn Particle Burst', 'Particle', 0, 0],
  ['Spawn Checkpoint', 'Checkpoint', 0, 0], ['Spawn Powerup', 'Powerup', 0, -40],
  ['Spawn Platform', 'Platform', 0, 64], ['Spawn Boss', 'Boss', 0, -64],
]) add(`spawn-${slug(name)}`, name, 'Object', 'action.spawn', { prefabId, x, y });

/* ----------------------------------------------------------------- objects */
for (const [name, base, config] of [
  ['Destroy Self', 'action.destroy', {}], ['Hide Self', 'action.setVisible', { visible: false }],
  ['Show Self', 'action.setVisible', { visible: true }], ['Hide UI Element', 'action.setVisible', { visible: false }],
]) add(`object-${slug(name)}`, name, 'Object', base, config);
add('object-destroy-children', 'Destroy Children', 'Object', 'action.destroy', { entityMode: 'children' });
add('object-hide-enemies', 'Hide Enemies', 'Object', 'action.setVisible', { visible: false, tag: 'enemy' });
add('object-show-enemies', 'Show Enemies', 'Object', 'action.setVisible', { visible: true, tag: 'enemy' });
add('object-destroy-all-enemies', 'Destroy All Enemies', 'Object', 'action.destroy', { tag: 'enemy' });

/* -------------------------------------------------------------- animation */
for (const name of ['idle', 'run', 'jump', 'fall', 'attack', 'hurt', 'death', 'win', 'walk', 'swim']) {
  add(`anim-play-${slug(name)}`, `Play "${name}"`, 'Animation', 'action.playAnimation', { name });
}
add('anim-stop', 'Stop Animation', 'Animation', 'action.stopAnimation', {});
add('anim-pause', 'Pause Animation', 'Animation', 'action.pauseAnimation', {});
for (const speed of [0.5, 1, 1.5, 2]) add(`anim-speed-${String(speed).replace('.', '-')}`, `Animation Speed ${speed}×`, 'Animation', 'action.setAnimationSpeed', { value: speed });
add('anim-play-attack-fast', 'Play Attack Fast', 'Animation', 'action.playAnimation', { name: 'attack' });

/* -------------------------------------------------------------- variables */
const VARIABLE_SETS = [
  ['Reset Score', 'score', 0], ['Reset Lives', 'lives', 3], ['Reset Coins', 'coins', 0], ['Reset Ammo', 'ammo', 30],
  ['Reset Timer', 'timer', 60], ['Reset Level', 'level', 1], ['Reset Combo', 'combo', 0], ['Reset Health', 'health', 100],
  ['Reset Mana', 'mana', 50], ['Reset XP', 'xp', 0], ['Reset Gold', 'gold', 0], ['Reset Keys', 'keys', 0],
  ['Set High Score', 'highScore', 0], ['Set Game State', 'gameState', 'playing'], ['Set Player Name', 'playerName', 'Player'],
];
for (const [title, name, value] of VARIABLE_SETS) add(`var-${slug(title)}`, title, 'Data', 'variable.set', { name, value });
const VARIABLE_ADDS = [
  ['Add Score 1', 'score', 1], ['Add Score 10', 'score', 10], ['Add Score 100', 'score', 100],
  ['Add Coin', 'coins', 1], ['Add Life', 'lives', 1], ['Lose Life', 'lives', -1],
];
for (const [title, name, amount] of VARIABLE_ADDS) add(`var-${slug(title)}`, title, 'Data', 'variable.add', { name, amount });

/* ------------------------------------------------------------------ logic */
for (const seconds of [0.1, 0.25, 0.5, 1, 2, 5]) add(`wait-${String(seconds).replace('.', '-')}`, `Wait ${seconds}s`, 'Logic', 'action.wait', { seconds });
add('once', 'Do Once', 'Logic', 'action.doOnce', {});
add('once-per-level', 'Do Once Per Level', 'Logic', 'action.doOnce', { key: 'level' });
add('once-per-scene', 'Do Once Per Scene', 'Logic', 'action.doOnce', { key: 'scene' });
add('gate-open', 'Gate Open', 'Logic', 'action.gate', { open: true });
add('gate-closed', 'Gate Closed', 'Logic', 'action.gate', { open: false });
for (const message of ['You win!', 'Game over', 'Level complete!', 'Try again', 'Victory!']) {
  add(`win-${slug(message)}`, `Win: ${message}`, 'Logic', 'action.win', { message });
}

/* ------------------------------------------------------------------ data */
const DATA_PRESETS = [
  ['Self', 'data.self', 'Data', {}],
  ['Find Player', 'data.find', 'Data', { name: 'Player' }],
  ['Player Position', 'data.position', 'Data', { entityId: 'Player' }],
  ['Player Velocity', 'data.velocity', 'Data', { entityId: 'Player' }],
  ['Player Rotation', 'data.rotation', 'Data', { entityId: 'Player' }],
  ['Player Scale', 'data.scale', 'Data', { entityId: 'Player' }],
  ['Player Children', 'data.children', 'Data', { entityId: 'Player' }],
  ['Mouse X', 'input.mouseX', 'Input', {}],
  ['Mouse Y', 'input.mouseY', 'Input', {}],
  ['Mouse Down', 'input.mouseDown', 'Input', {}],
  ['Jump Held', 'input.keyHeld', 'Input', { key: 'Space' }],
  ['Jump Pressed', 'input.keyPressed', 'Input', { key: 'Space' }],
  ['Move Axis', 'input.axis', 'Input', { action: 'horizontal' }],
  ['Touch Active', 'input.touch', 'Input', {}],
];
for (const [title, base, category, config] of DATA_PRESETS) add(`data-${slug(title)}`, title, category, base, config);

export const GAME_EXTRA_ROWS = ROWS;

const human = (key) => String(key).replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
function fieldType(value) {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (value && typeof value === 'object') return 'json';
  if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) return 'color';
  return 'text';
}

export function buildGameExtraNodes(baseDefs) {
  const byType = new Map(baseDefs.map((def) => [def.type, def]));
  return ROWS.map((row) => {
    const base = byType.get(row.base);
    if (!base) throw new Error(`Game preset ${row.suffix} references unknown node ${row.base}`);
    const fields = [...(base.fields || [])];
    for (const [key, value] of Object.entries(row.config || {})) {
      if ((base.fields || []).some((field) => field.key === key)) continue;
      if (value && typeof value === 'object') continue;
      fields.push({ key, label: human(key), type: fieldType(value), default: value });
    }
    return {
      ...base,
      type: `x-${row.suffix}`,
      title: row.title,
      category: row.category || base.category,
      description: `${row.title} — preset of ${base.title}. ${base.description || ''}`.trim(),
      defaults: { ...(base.defaults || {}), ...row.config, __base: base.type, __config: row.config },
      fields,
      preset: { base: base.type, config: row.config },
    };
  });
}
