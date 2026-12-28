// Client-side transition: changes the URL and loads the next page's script, without a page load
window.openDetail = () => {
  history.pushState({}, "", "/detail");
  document.title = "Detail";
  const script = document.createElement("script");
  script.src = "/detail.js";
  document.body.append(script);
};
// Client-side transition in a webpack dev server app. The first module makes js-debug match its own
// breakpoints by file name, and the chunk settings.js then has the same name as its module settings.jsx.
window.openSettings = () => {
  (0, eval)(
    '0\n//# sourceURL=webpack-internal:///./router.js\n//# sourceMappingURL=data:application/json,{"version":3,"sources":[],"mappings":""}',
  );
  history.pushState({}, "", "/settings");
  const script = document.createElement("script");
  script.src = "/settings.js";
  document.body.append(script);
};
