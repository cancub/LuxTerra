/**
 * Shared mobile picker overlay helper:
 * Dims the viewport and expands a popover from the triggering button's center.
 * Closes when the user taps the backdrop, presses Escape, or calls close().
 */

let activeCleanup = null;

export function closeMobileExpandedPicker() {
  if (typeof activeCleanup === 'function') {
    const fn = activeCleanup;
    activeCleanup = null;
    fn();
  }
}

export function openMobileExpandedPicker({ anchorEl, contentEl, onClose = null } = {}) {
  if (typeof document === 'undefined' || !anchorEl || !contentEl) {
    return { close: () => {} };
  }

  closeMobileExpandedPicker();

  const backdrop = document.createElement('div');
  backdrop.className = 'mobile-picker-backdrop';

  const popover = document.createElement('div');
  popover.className = 'glass-panel mobile-expanded-picker-popover';
  popover.setAttribute('role', 'dialog');
  popover.appendChild(contentEl);

  document.body.appendChild(backdrop);
  document.body.appendChild(popover);

  const rect = anchorEl.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const vw = window.innerWidth || 375;
  const vh = window.innerHeight || 667;

  const anchorCx = rect.left + rect.width / 2;
  const anchorCy = rect.top + rect.height / 2;

  const left = Math.max(12, Math.min(vw - popRect.width - 12, Math.round(anchorCx - popRect.width / 2)));
  const bottom = Math.max(16, Math.round(vh - rect.top + 12));
  const top = vh - bottom - popRect.height;

  popover.style.left = `${left}px`;
  popover.style.bottom = `${bottom}px`;

  const originX = Math.round(anchorCx - left);
  const originY = Math.round(anchorCy - top);
  popover.style.transformOrigin = `${originX}px ${originY}px`;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (activeCleanup === close) activeCleanup = null;
    backdrop.classList.remove('is-open');
    popover.classList.remove('is-open');
    document.removeEventListener('keydown', onKeyDown);
    setTimeout(() => {
      backdrop.remove();
      popover.remove();
    }, 180);
    if (typeof onClose === 'function') {
      onClose();
    }
  };

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      close();
    }
  };

  backdrop.addEventListener('click', (e) => {
    e.stopPropagation();
    close();
  });
  document.addEventListener('keydown', onKeyDown);

  activeCleanup = close;
  requestAnimationFrame(() => {
    if (closed) return;
    backdrop.classList.add('is-open');
    popover.classList.add('is-open');
  });

  return { close };
}
