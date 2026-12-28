function renderSettings(userName) {
  const mode = "settings";
  document.body.dataset.label = mode + userName;
}

renderSettings("guest");
