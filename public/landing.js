// Landing page only: the layout demo and the button at the end.
for (const b of document.querySelectorAll('.mmodes button')) b.onclick = () => {
  document.querySelector('.mock').dataset.view = b.dataset.view;
  for (const x of b.parentElement.children) x.setAttribute('aria-pressed', x === b);
};
document.getElementById('start').onclick = (e) => {
  e.preventDefault();
  scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  document.getElementById('name').focus({ preventScroll: true });
};
