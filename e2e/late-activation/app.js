// Runs until it is stopped, so the test can pause and resume it as often as it needs.
let count = 0;

function tick() {
  count++;
  const doubled = count * 2;
  return doubled;
}

setInterval(tick, 200);
