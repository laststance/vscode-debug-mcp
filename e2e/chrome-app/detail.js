function renderDetail(detailId) {
  const mode = "detail";
  const label = mode + detailId;
  document.body.dataset.label = label;
}

renderDetail(1);
