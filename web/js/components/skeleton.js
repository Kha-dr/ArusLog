/**
 * Route-aware shimmer skeletons shown while a view module & its initial data load.
 * @param {HTMLElement} container
 * @param {string} path
 */
export function renderRouteSkeleton(container, path) {
  if (path === '/onboarding') {
    container.innerHTML = '';
    return;
  }

  const skelCard = (body) => /*html*/ `<div class="arus-skel-card">${body}</div>`;
  const line = (w, h = '0.9rem', cls = '') =>
    /*html*/ `<div class="arus-skel arus-skel-line ${cls}" style="width:${w};height:${h};"></div>`;

  if (path === '/transactions') {
    const isWide = localStorage.getItem('aruslog_tx_table_wide') === '1';
    container.innerHTML = /*html*/ `
      <div class="container-fluid px-md-5 py-3">
        <div class="arus-skel-card mx-auto mb-3" style="width: min(100%, 340px);">
          ${line('45%', '0.85rem', 'mb-2')}${line('75%', '1.75rem', 'mb-2')}${line('55%', '0.8rem')}
        </div>
        <div class="container my-3">
          <div class="row g-3">
            <div class="col-12 d-flex justify-content-center">${line('min(100%, 340px)', '2.4rem')}</div>
            <div class="col-12">${skelCard(`<div class="row g-2 mb-2"><div class="col-6 col-sm-4">${line('100%', '3.6rem')}</div><div class="col-6 col-sm-4">${line('100%', '3.6rem')}</div><div class="col-12 col-sm-4">${line('100%', '3.6rem')}</div></div>${line('140px', '0.8rem', 'mx-auto')}`)}</div>
            <div class="col-12 col-md-6">${skelCard(`${line('40%', '1rem', 'mx-auto mb-3')}<div class="arus-skel" style="height:425px;"></div>`)}</div>
            <div class="col-12 col-md-6">${skelCard(`${line('45%', '1rem', 'mx-auto mb-3')}<div class="arus-skel" style="height:425px;"></div>`)}</div>
          </div>
        </div>
        <div class="${isWide ? 'container-fluid px-md-4' : 'container'}">
          ${skelCard(`${line('100%', '2.2rem', 'mb-2')}${line('100%', '1.8rem', 'mb-2')}${line('100%', '1.8rem')}`)}
        </div>
      </div>`;
    return;
  }

  if (path === '/rekening') {
    container.innerHTML = /*html*/ `
      <div class="container py-3">
        <div class="d-flex justify-content-between align-items-center mb-3">${line('120px', '1.4rem')}${line('145px', '2rem')}</div>
        ${skelCard(`${line('110px', '1.2rem', 'mx-auto mb-2')}${line('50%', '1.9rem', 'mx-auto mb-3')}<div class="row g-2"><div class="col-12 col-sm-4">${line('100%', '3.2rem')}</div><div class="col-12 col-sm-4">${line('100%', '3.2rem')}</div><div class="col-12 col-sm-4">${line('100%', '3.2rem')}</div></div>`)}
        <div class="row g-3 my-2">
          <div class="col-12 col-md-4">${skelCard(`${line('45%', '0.9rem', 'mb-2')}${line('70%', '1.4rem')}`)}</div>
          <div class="col-12 col-md-4">${skelCard(`${line('45%', '0.9rem', 'mb-2')}${line('70%', '1.4rem')}`)}</div>
          <div class="col-12 col-md-4">${skelCard(`${line('45%', '0.9rem', 'mb-2')}${line('70%', '1.4rem')}`)}</div>
        </div>
        <div class="mt-3">${skelCard(`${line('min(100%, 260px)', '1.8rem', 'mx-auto mb-3')}${line('100%', '2.2rem', 'mb-2')}${line('100%', '1.8rem', 'mb-2')}${line('100%', '1.8rem')}`)}</div>
        <div class="mt-3 mb-4">${skelCard(`${line('min(100%, 320px)', '2.2rem', 'mx-auto mb-3')}${line('90px', '1.1rem', 'mx-auto mb-3')}<div class="arus-skel" style="height:300px;"></div>`)}</div>
      </div>`;
    return;
  }

  if (path === '/analisis') {
    container.innerHTML = /*html*/ `
      <div class="container py-3">
        ${skelCard(`<div class="d-flex justify-content-between flex-wrap gap-2 mb-3">${line('180px', '1.3rem')}${line('260px', '2rem')}</div><div class="row g-2"><div class="col-12 col-md-4">${line('100%', '4.2rem')}</div><div class="col-12 col-md-4">${line('100%', '4.2rem')}</div><div class="col-12 col-md-4">${line('100%', '4.2rem')}</div></div>`)}
        <div class="row g-3 mt-1">
          <div class="col-12 col-lg-8">${skelCard(`<div class="arus-skel" style="height:260px;"></div>`)}</div>
          <div class="col-12 col-lg-4">${skelCard(`<div class="arus-skel" style="height:260px;"></div>`)}</div>
        </div>
      </div>`;
    return;
  }

  if (path === '/wishlist') {
    container.innerHTML = /*html*/ `
      <div class="container py-3">
        <div class="d-flex justify-content-between align-items-center mb-3">${line('160px', '1.5rem')}<div class="arus-skel rounded-circle" style="width:3rem;height:3rem;"></div></div>
        <div class="row g-3">
          <div class="col-12 col-md-6">${skelCard(`${line('60%', '1.1rem', 'mb-2')}${line('40%', '1.3rem', 'mb-2')}${line('80%', '0.85rem')}`)}</div>
          <div class="col-12 col-md-6">${skelCard(`${line('55%', '1.1rem', 'mb-2')}${line('35%', '1.3rem', 'mb-2')}${line('75%', '0.85rem')}`)}</div>
        </div>
      </div>`;
    return;
  }

  if (path === '/setting') {
    container.innerHTML = /*html*/ `
      <div class="container py-3">
        <div class="d-flex justify-content-between align-items-center mb-3">${line('110px', '1.5rem')}${line('60px', '1.4rem')}</div>
        <div class="row g-3">
          <div class="col-12 col-lg-7">${skelCard(`${line('45%', '1.1rem', 'mb-3')}${line('100%', '2.4rem', 'mb-2')}${line('100%', '2.4rem')}`)}</div>
          <div class="col-12 col-lg-5">${skelCard(`${line('50%', '1.1rem', 'mb-3')}${line('100%', '2.4rem', 'mb-2')}${line('100%', '2.4rem')}`)}</div>
        </div>
      </div>`;
    return;
  }

  // /record or fallback
  container.innerHTML = /*html*/ `
    <div class="container py-3" style="max-width: 680px;">
      ${skelCard(`${line('45%', '1.4rem', 'mx-auto mb-3')}${line('100%', '2.6rem', 'mb-3')}${line('100%', '2.6rem', 'mb-3')}${line('100%', '2.6rem', 'mb-3')}${line('100%', '2.8rem')}`)}
    </div>`;
}
