/* Snapshot only the compiled, currently selected answer. No replay of model
 * markup or handlers, no document screenshot, and no new resource requests. */
(() => {
  const svg = 'http://www.w3.org/2000/svg';
  const html = 'http://www.w3.org/1999/xhtml';
  const tags = new Set(('main section article div figure figcaption h1 h2 h3 h4 p span b strong em small ' +
    'ul ol li br time button img meter input').split(' '));
  const shapes = new Set('svg g path circle ellipse rect line polyline polygon text tspan title desc'.split(' '));
  const attributes = new Set(('viewBox x y x1 y1 x2 y2 cx cy r rx ry width height dx dy stroke-width ' +
    'stroke-dashoffset font-size d points stroke-dasharray fill stroke transform opacity fill-opacity ' +
    'stroke-opacity stroke-linecap stroke-linejoin fill-rule text-anchor font-weight').split(' '));
  const properties = ('display box-sizing width min-width max-width max-height margin padding border border-radius ' +
    'background-color color color-scheme font-family font-size font-weight font-style line-height letter-spacing ' +
    'font-variant-numeric text-align white-space overflow-wrap list-style-type object-fit flex flex-wrap gap ' +
    'grid-template-columns align-items justify-content accent-color').split(' ');

  function check(valid) {
    if (!valid) throw new Error('This visual answer cannot be exported.');
  }

  // Draw only a decoded app thumbnail. Never copy a source URL into the SVG.
  function thumbnail(image) {
    const path = image.getAttribute('src');
    check(/^\/api\/frames\/\d{10,16}\/thumbnail$/.test(path) &&
      image.currentSrc === new URL(path, location.origin).href);
    if (!image.complete) throw new Error('Wait for screenshots to load and try again.');
    if (!image.naturalWidth) return null;
    check(image.naturalWidth <= 480 && image.naturalHeight <= 300);
    const surface = document.createElement('canvas');
    surface.width = image.naturalWidth;
    surface.height = image.naturalHeight;
    surface.getContext('2d').drawImage(image, 0, 0);
    return surface.toDataURL('image/png');
  }

  function snapshot(host, main, width, height, scale) {
    const xml = document.implementation.createDocument(svg, 'svg');
    const root = xml.documentElement;
    root.setAttribute('width', Math.ceil(width * scale));
    root.setAttribute('height', Math.ceil(height * scale));
    root.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    const frame = xml.createElementNS(svg, 'foreignObject');
    frame.setAttribute('width', width); frame.setAttribute('height', height);
    root.append(frame);
    const wrapper = xml.createElementNS(html, 'div');
    frame.append(wrapper);
    let count = 0;
    function copy(node, parent) {
      if (node.nodeType === Node.TEXT_NODE) {
        parent.append(xml.createTextNode(node.data));
        return;
      }
      check(++count <= 161);
      const style = getComputedStyle(node);
      if (style.display === 'none') return;
      const tag = node.localName;
      const vector = node.namespaceURI === svg;
      check(vector ? shapes.has(tag) : node.namespaceURI === html && tags.has(tag));
      const child = xml.createElementNS(node.namespaceURI, tag);
      if (vector) {
        for (const { name, value } of node.attributes) {
          if (!attributes.has(name)) continue;
          if (name === 'fill' || name === 'stroke') check(/^(?:#[\da-f]{3,8}|[a-z]{1,24})$/i.test(value));
          child.setAttribute(name, value);
        }
        if (tag === 'svg') {
          if (!node.hasAttribute('fill')) child.setAttribute('fill', 'currentColor');
          child.style.cssText = 'display:block;overflow:hidden';
          child.style.width = style.width; child.style.height = style.height;
        }
      } else {
        for (const property of properties) child.style.setProperty(property, style.getPropertyValue(property));
        if (tag === 'input' || tag === 'meter') {
          if (tag === 'input') child.setAttribute('type', 'range');
          for (const key of ['min', 'max', 'value']) child.setAttribute(key, node[key]);
        }
        if (tag === 'img') {
          const pixels = thumbnail(node);
          if (pixels) child.setAttribute('src', pixels);
          child.setAttribute('alt', node.alt);
          child.style.height = style.height;
        }
      }
      parent.append(child);
      for (const descendant of node.childNodes) copy(descendant, child);
    }
    const base = getComputedStyle(host);
    wrapper.style.cssText = 'width:100%;height:100%;overflow:hidden';
    for (const key of ['background-color','color','color-scheme','font-family','font-size','line-height']) {
      wrapper.style.setProperty(key, base.getPropertyValue(key));
    }
    if (/^radial-gradient\(/.test(base.backgroundImage) && !/url|image-set/i.test(base.backgroundImage)) {
      wrapper.style.backgroundImage = base.backgroundImage;
    }
    copy(main, wrapper);
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(root));
  }

  window.openrelifeVisualPNG = async host => {
    const main = host?.shadowRoot?.querySelector(':scope > main') || host?.shadowRoot?.querySelector('main');
    check(host?.isConnected && host.matches('.agent-visual-document') && main);
    const width = host.scrollWidth, height = host.scrollHeight;
    check(width > 0 && height > 0 && width <= 8192 && height <= 8192);
    const scale = Math.min(2, 4096 / width, 4096 / height, Math.sqrt(8000000 / (width * height)));
    const image = new Image();
    image.src = snapshot(host, main, width, height, scale);
    await image.decode();
    check(host.isConnected && image.naturalWidth <= 4096 && image.naturalHeight <= 4096);
    const surface = document.createElement('canvas');
    surface.width = image.naturalWidth; surface.height = image.naturalHeight;
    surface.getContext('2d').drawImage(image, 0, 0);
    const png = await new Promise(resolve => surface.toBlob(resolve, 'image/png'));
    check(png && host.isConnected);
    return new Uint8Array(await png.arrayBuffer());
  };
})();
