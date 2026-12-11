'use strict';

const close = () => window.close();
document.getElementById('close')?.addEventListener('click', close);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') close();
});
