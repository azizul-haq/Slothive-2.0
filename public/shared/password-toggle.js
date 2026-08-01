// Adds a show/hide eye toggle to every password input, including inputs
// that are inserted into the DOM after load (e.g. profile password forms).

function enhance(input) {
  if (input.dataset.pwToggled) return;
  input.dataset.pwToggled = '1';

  const wrapper = document.createElement('div');
  wrapper.className = 'relative';
  input.parentNode.insertBefore(wrapper, input);
  wrapper.appendChild(input);
  input.classList.add('pr-10');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 grid place-items-center text-tx3 hover:text-tx2';
  btn.setAttribute('aria-label', 'Show password');
  btn.tabIndex = -1;
  const eyeSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const eyeOffSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
  btn.innerHTML = eyeSvg;

  btn.addEventListener('click', () => {
    const nowShowing = input.type === 'password';
    input.type = nowShowing ? 'text' : 'password';
    btn.innerHTML = nowShowing ? eyeOffSvg : eyeSvg;
    btn.setAttribute('aria-label', nowShowing ? 'Hide password' : 'Show password');
  });

  wrapper.appendChild(btn);
}

function scan(root) {
  root.querySelectorAll('input[type="password"]').forEach(enhance);
}

scan(document);

new MutationObserver((mutations) => {
  for (const m of mutations) {
    m.addedNodes.forEach((node) => {
      if (node.nodeType !== 1) return;
      if (node.matches && node.matches('input[type="password"]')) enhance(node);
      if (node.querySelectorAll) scan(node);
    });
  }
}).observe(document.documentElement, { childList: true, subtree: true });
