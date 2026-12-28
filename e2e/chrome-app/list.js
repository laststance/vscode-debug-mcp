// Client-side transition: changes the URL and loads the next page's script, without a page load
window.openDetail = () => {
  history.pushState({}, "", "/detail");
  document.title = "Detail";
  const script = document.createElement("script");
  script.src = "/detail.js";
  document.body.append(script);
};
