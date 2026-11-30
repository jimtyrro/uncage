import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import * as cheerio from 'cheerio';
import type { ExporterStrategy } from '../types.js';

export function routeToAstroFilename(route: string): string {
  if (!route || route === '/' || route === '/index') return 'index.astro';
  let clean = route.replace(/^\//, '').replace(/\/$/, '').trim();
  clean = clean.replace(/\.html$/i, '');
  clean = clean.replace(/[^a-zA-Z0-9_/-]+/g, '-');
  return `${clean}.astro`;
}

/**
 * Framer's own "More Templates / Use for Free" marketplace cross-sell card is
 * a live component in the page's React tree, not just static markup — it gets
 * re-created by client-side hydration even when deleted from the server HTML.
 * Its wrapper element has no stable id/class (the class is a per-template
 * content hash), so we detect it structurally: find the marketplace-listing
 * anchors (framer.com/@<author>/?tab=marketplace, or
 * framer.com/community/marketplace/templates/*, or the framer.link/<slug>
 * short-domain form some newer templates use for the same "Get it for FREE"
 * widget — confirmed live: a template whose card linked to
 * framer.link/Dermato went undetected under the framer.com-only patterns,
 * so the widget rendered on every page uncaught by either the static removal
 * or the runtime guard) and take the nearest common ancestor's first class
 * as the identity selector to neutralize.
 *
 * The href match must stay narrow: some templates also carry an unrelated
 * "design credit" link to framer.com/marketplace/creator/<author> elsewhere
 * on the page (e.g. a project detail page's attribution footer). A looser
 * match that also caught that link computed a "common ancestor" all the way
 * up at the page's own root wrapper — and the resulting guard script then
 * deleted the entire page on every hydration. `isLayoutRoot` is a second,
 * independent safety net against exactly that failure mode, and applies
 * regardless of which anchor pattern matched.
 *
 * Third safety net, `MAX_PROMO_CLASS_USES`: the runtime guard deletes EVERY
 * element carrying the returned class, on every page load. A promo card is a
 * single element (a handful at most when the page renders one copy per
 * breakpoint), so a class shared by many elements cannot be the card. Confirmed
 * live (quadro): the page's footer credit "Template handcrafted by <author>" is
 * an <a class="framer-text …" href="https://framer.link/<author>">; with that
 * single matching anchor the "common ancestor" is the anchor itself, its first
 * class is `framer-text` (on every text element, 299 on the home page), and
 * the guard script removed all text, headings, nav labels and buttons the
 * moment the page loaded, while the saved HTML (and a no-JavaScript view)
 * looked complete.
 */
function isLayoutRoot($: cheerio.CheerioAPI, el: any): boolean {
  const node = $(el);
  if (node.is('body') || node.is('html')) return true;
  if (node.attr('data-layout-template') != null) return true;
  if (node.attr('id') === 'main') return true;
  return false;
}

const MAX_PROMO_CLASS_USES = 8;

export function detectPromoWidgetClass($: cheerio.CheerioAPI): string | null {
  const anchors = $('a[href*="framer.com"], a[href*="framer.link"]').filter((_, el) => {
    const href = $(el).attr('href') || '';
    return /framer\.com\/@[^/"']+\/\?tab=marketplace/i.test(href) ||
      /framer\.com\/community\/marketplace\/templates\//i.test(href) ||
      /^https?:\/\/framer\.link\//i.test(href);
  });
  if (anchors.length === 0) return null;

  function ancestorChain(el: any): any[] {
    const chain: any[] = [];
    let cur = $(el);
    while (cur.length) {
      chain.push(cur.get(0));
      cur = cur.parent();
    }
    return chain;
  }

  let common = ancestorChain(anchors.get(0));
  anchors.each((i, el) => {
    if (i === 0) return;
    const otherSet = new Set(ancestorChain(el));
    common = common.filter((node) => otherSet.has(node));
  });

  const target = common[0];
  if (!target) return null;
  if (isLayoutRoot($, target)) return null;
  const classAttr = $(target as any).attr('class') || '';
  const cls = classAttr.split(/\s+/).filter(Boolean)[0];
  if (!cls) return null;
  const uses = $('[class]').filter((_, el) => ($(el).attr('class') || '').split(/\s+/).includes(cls)).length;
  if (uses > MAX_PROMO_CLASS_USES) return null;
  return cls;
}

/**
 * Core logic of the SplitText duplicate-DOM runtime guard (see its call
 * site in `compile()` for the full incident writeup). Exported and kept as
 * a plain, typed function so it can be unit-tested directly against a
 * lightweight fake DOM without a real browser -- the actual runtime guard
 * embeds this exact function's source via `.toString()` into the injected
 * `<script>` tag, so a passing unit test here is a guarantee about the
 * shipped behavior, not a parallel reimplementation that could drift out
 * of sync with it.
 *
 * The artifact is RECURSIVE SELF-NESTING, not sibling duplication: when
 * the re-split runs against an element it already split before (without
 * reverting first), it reads that element's existing content -- which is
 * itself a whole `<span class="…word1">` (or `…letter1`, `…letter1-mask`)
 * subtree -- and wraps THAT as if it were plain text, producing a second,
 * fresh copy of the exact same wrapper class nested a few levels inside
 * the first one (confirmed live on linoxa: outer, stuck
 * `gsap_split_letter1` directly contains, as its only descendant chain,
 * another element with the identical class `gsap_split_letter1`,
 * correctly revealed, several levels deeper). A plain sibling-duplicate
 * scan never finds this, because the two copies aren't siblings.
 *
 * Detected by walking down an element's *single-child* descent chain
 * (deliberately only through nodes with exactly one child -- a real
 * branch, e.g. a word's several sibling letters, immediately stops the
 * walk) looking for a descendant whose class attribute is IDENTICAL,
 * character-for-character, to the element it started from. An exact
 * full-class match this deep in an unbroken single-child chain has no
 * innocent explanation -- it's always this self-nesting artifact, never
 * legitimate content (real markup doesn't wrap an element in a chain of
 * single-purpose wrappers that ends in its own exact twin). When found,
 * the OUTER element is replaced by the matched inner one, discarding the
 * redundant wrapper chain between them; recursion then continues from
 * the promoted element in case of a triple (or deeper) re-split.
 *
 * The entry check is deliberately gated on `el.children.length === 1`:
 * only single-child elements are candidates for *being* a self-nested
 * wrapper. A word span with several sibling letters is never itself
 * self-nested (each of ITS letters might independently be, and gets
 * checked on its own recursive visit) -- without this gate, an early
 * prototype anchored the search on a multi-child word's arbitrary first
 * child, found a match belonging to only that one letter, and hoisted it
 * to replace the whole word, silently deleting that word's other
 * letters. Scoping to classes containing "split" keeps this from ever
 * touching unrelated single-child wrapper chains elsewhere on a page.
 */
export function collapseSelfNestedSplit(el: { nodeType: number; className: string; children: ArrayLike<any>; parentNode: { replaceChild(next: any, prev: any): void } | null } | null | undefined): void {
  if (!el || el.nodeType !== 1) return;
  if (el.children.length === 1) {
    const cls = el.className;
    if (typeof cls === 'string' && cls && /split/i.test(cls) && /[0-9]+(-[a-z]+)?(\s|$)/i.test(cls)) {
      let cur = el.children[0];
      let depth = 0;
      while (cur && cur.children.length === 1 && depth < 20) {
        if (cur.className === cls) break;
        cur = cur.children[0];
        depth++;
      }
      if (cur && cur.className === cls && el.parentNode) {
        el.parentNode.replaceChild(cur, el);
        collapseSelfNestedSplit(cur);
        return;
      }
    }
  }
  for (const child of Array.prototype.slice.call(el.children)) {
    collapseSelfNestedSplit(child);
  }
}

export const astroStrategy: ExporterStrategy = {
  name: 'Astro',
  format: 'astro',
  description: 'Astro static site — multi-page .astro output, zero client-side framework required',

  async compile(outputDir: string, pages: Record<string, string>): Promise<void> {
    console.log('  [Compiler] Compiling Astro pages...');

    const pagesDir = path.join(outputDir, 'src', 'pages');

    // --- Pass 1: per-page DOM cleanup + style-block extraction ------------
    // Framer inlines every page's CSS as several <style> tags (60-78% of a
    // captured page's bytes, confirmed by measurement) that are near-
    // identical across pages -- one page's font-face block, SSR-minified
    // component CSS, etc. are byte-for-byte the same as every other page's.
    // Pulling them out here (before serializing to a per-page HTML string)
    // and content-hashing across ALL pages lets identical blocks collapse
    // to a single shared file instead of shipping full text on every page.
    const perPage: Array<{ route: string; filename: string; $: cheerio.CheerioAPI; promoClass: string | null; styleTexts: string[] }> = [];

    for (const [route, htmlContent] of Object.entries(pages)) {
      const filename = routeToAstroFilename(route);
      const $ = cheerio.load(htmlContent);

      // Framer's own attribution/telemetry chrome baked into every export.
      // Safe to remove outright — none of these get re-created by hydration.
      // #__framer-editorbar-container is the floating "Edit Content" pencil
      // trigger button — a separate element from the #__framer-editorbar
      // iframe/panel it opens, confirmed missing from this list live (the
      // panel was correctly gone, but the trigger button that opens it kept
      // showing up bottom-right on every page).
      $('#__framer-editorbar').remove();
      $('#__framer-editorbar-container').remove();
      $('#__framer-badge-container').remove();
      $('script[data-fid]').remove();

      // Framer emits relative hrefs (./, ../, ../../) for internal nav
      // whose depth assumes a FLATTER routing model than Astro's actual
      // static output produces. Astro serves each page as
      // <route>/index.html, and every static file server this ends up
      // deployed behind (confirmed live: nginx via the project's own
      // Dockerfile) treats that as a real directory -- so a page's own
      // effective URL depth is one level deeper than the relative math
      // assumed when Framer originally generated these hrefs. Confirmed
      // live on a real deployed build: clicking a footer "About" link
      // (captured as href="../about") from a blog post page resolved to
      // /blog/about, which doesn't exist, instead of /about -- broken
      // navigation on every internal link on every page nested more than
      // one level deep (any blog post, any project/work page).
      //
      // Fixed by resolving each relative href against this page's own
      // route treated as a FILE, not a directory (i.e. no trailing slash
      // on the base) -- confirmed live this exactly cancels out the extra
      // directory-index level a real static file server adds, matching
      // Framer's original assumption. Verified against every real
      // relative href pattern observed on arkitect (./, ../, ../../,
      // ../about, ../work/wave-house, ./category/design) -- all resolve
      // to the correct absolute destination this way.
      //
      // Scoped to hrefs starting with `.` specifically so this never
      // touches absolute paths, external URLs, or special schemes
      // (mailto:, tel:, #anchor) -- and is a no-op on Webflow captures,
      // confirmed live to already emit absolute paths with no relative
      // hrefs at all.
      $('a[href^="."]').each((_, el) => {
        const href = $(el).attr('href')!;
        try {
          const resolved = new URL(href, 'https://uncage.invalid' + route).pathname;
          $(el).attr('href', resolved);
        } catch {
          // Malformed href -- leave it as captured rather than crash the
          // whole compile over one bad link.
        }
      });

      // Same stale-SRI-hash bug as html.ts: integrity is computed against
      // the original remote file's bytes, not our local capture - once
      // href/src is rewritten, the browser silently drops the resource
      // (missing from document.styleSheets/never executes, no console
      // error). Confirmed live on a Webflow capture: this alone was why
      // the whole page rendered unstyled with jQuery/Webflow's own
      // interaction JS never running.
      $('link[integrity], script[integrity]').each((_, el) => {
        const url = $(el).attr('href') || $(el).attr('src') || '';
        if (url.includes('assets/')) {
          $(el).removeAttr('integrity');
          $(el).removeAttr('crossorigin');
        }
      });

      // GSAP `.from()`-style entrance-reveal animations (common in
      // Webflow templates: fade/slide/blur-in cards, headings, etc.)
      // capture their "natural" end-state from the element's CURRENT
      // computed style at tween-CREATION time (immediateRender +
      // runBackwards under the hood), then immediately render the
      // "from" (hidden) state -- exactly what a crawler captures
      // mid-page-load, before any scroll has happened. Confirmed live
      // on hollow's "Meet the Team" cards: shipping that captured
      // opacity:0 as the page's OWN initial served state means
      // Webflow's identical, unmodified init script re-runs its
      // .from() setup on every fresh page load and reads the ALREADY-
      // baked-in opacity:0 as the "natural" value to reveal TOWARD --
      // producing a tween that animates from 0 to 0, a permanent
      // no-op. Confirmed via a live side-by-side scroll test: the
      // exact same synthetic scroll event correctly reveals the cards
      // on the original live site (opacity 0 -> 1) but never fires
      // visibly on our captured export, even given several seconds of
      // uninterrupted wait time -- not a timing/interruption issue,
      // the underlying tween itself is degenerate.
      //
      // Fixed by stripping the whole inline style attribute at export
      // time for any element carrying both GSAP's own CSS Individual
      // Transform Properties reset (`translate: none; rotate: none;
      // scale: none;` -- never present on a plain CSS-authored
      // transform, confirmed elsewhere in this file) AND a baked-in
      // `opacity: 0` -- restoring the element to its true CSS-authored
      // (visible) state on first paint. Webflow's own unmodified init
      // script then runs FRESH against that correct starting point,
      // exactly as it would on the original live site's own first
      // load, and correctly re-captures opacity:1 as the natural value
      // before re-hiding and re-revealing it on scroll as designed.
      // Scoped specifically to opacity:0 (not opacity:1, which is
      // stuckTransformGuard's own separate, already-revealed-but-one-
      // leftover-term territory below) -- an element mid-way through a
      // correctly firing animation never sits at exactly this
      // combination on first paint.
      $('[style]').each((_, el) => {
        const style = $(el).attr('style') || '';
        if (/translate:\s*none;\s*rotate:\s*none;\s*scale:\s*none;/.test(style) && /opacity:\s*0(?:[^.]|$)/.test(style)) {
          $(el).removeAttr('style');
        }
      });

      const promoClass = detectPromoWidgetClass($);

      // Pull <style> blocks out for cross-page extraction. Left in place
      // (and handled by the existing is:global string-replace below) if
      // empty — a handful of Framer's own <style data-framer-css> tags ship
      // with zero content, not worth a file + import for nothing. Webflow
      // captures, which already externalize almost all their CSS via
      // <link>, naturally fall through this loop finding zero or
      // near-nothing to extract — no special-case needed, the content-hash
      // pipeline below is a no-op when there's nothing to hash.
      const styleTexts: string[] = [];
      $('style').each((_, el) => {
        const text = $(el).text();
        if (!text.trim()) return;
        styleTexts.push(text);
        $(el).remove();
      });

      perPage.push({ route, filename, $, promoClass, styleTexts });
    }

    // --- Pass 2: content-addressed dedup across all pages -----------------
    // One file per distinct byte-for-byte CSS text, named by content hash
    // (identical text anywhere becomes the identical file, regardless of
    // which page or which ordinal <style> position it came from). Folder
    // placement (global/shared/pages) is purely organizational — the
    // per-page frontmatter import list below always follows that page's
    // own original tag order, so cascade order is preserved per page even
    // though a chunk shared by two pages might sit at different ordinal
    // positions in each of them.
    const styleFiles = new Map<string, { relPath: string; content: string }>(); // hash -> file
    const hashOf = (text: string) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);
    const usageCount = new Map<string, number>(); // hash -> how many pages use it

    for (const p of perPage) {
      const seen = new Set<string>();
      for (const text of p.styleTexts) {
        const hash = hashOf(text);
        if (seen.has(hash)) continue; // same page repeating the same block only counts once
        seen.add(hash);
        usageCount.set(hash, (usageCount.get(hash) || 0) + 1);
        if (!styleFiles.has(hash)) styleFiles.set(hash, { relPath: '', content: text });
      }
    }

    const totalPages = perPage.length;
    const routeSlug = (route: string) => routeToAstroFilename(route).replace(/\.astro$/, '');
    for (const [hash, file] of styleFiles) {
      const count = usageCount.get(hash) || 0;
      if (count === totalPages && totalPages > 1) {
        file.relPath = `styles/global/${hash}.css`;
      } else if (count >= 2) {
        file.relPath = `styles/shared/${hash}.css`;
      } else {
        // Exactly one page uses it — file the page(s) that use it under.
        const owner = perPage.find((p) => p.styleTexts.some((t) => hashOf(t) === hash));
        const slug = owner ? routeSlug(owner.route) : 'misc';
        file.relPath = `styles/pages/${slug}/${hash}.css`;
      }
    }

    for (const file of styleFiles.values()) {
      const fullPath = path.join(outputDir, 'src', file.relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, file.content, 'utf-8');
    }
    if (styleFiles.size > 0) {
      const globalCount = [...styleFiles.values()].filter((f) => f.relPath.startsWith('styles/global/')).length;
      const sharedCount = [...styleFiles.values()].filter((f) => f.relPath.startsWith('styles/shared/')).length;
      const pageCount = styleFiles.size - globalCount - sharedCount;
      console.log(`        Extracted ${styleFiles.size} CSS file(s): ${globalCount} global, ${sharedCount} shared, ${pageCount} page-specific`);
    }

    // --- Pass 3: finish each page -------------------------------------
    for (const p of perPage) {
      const { route, filename, $, promoClass, styleTexts } = p;

      let html = '<!DOCTYPE html>\n' + $.html();

      // Astro's template language treats a bare `{` in HTML body content as
      // the start of a JS expression (same rule as JSX) -- so any captured
      // page whose actual content happens to contain literal curly braces
      // (a code sample shown as text, a "use the {variable} placeholder"
      // sentence, anything like that) makes the Astro compiler try to parse
      // whatever follows as JavaScript and fail with a bare "Unexpected
      // token", pointing at some mid-page line that looks nothing like the
      // real problem. Confirmed live: a Webflow template's own "how to
      // integrate Lenis smooth scroll" documentation page, showing example
      // init code (`new Lenis({...})`) as syntax-highlighted text, broke
      // the whole build over one `{` in that displayed sample -- not
      // anything specific to Lenis or that template, this hits any
      // captured page with visible curly-brace content.
      //
      // Fixed by escaping to numeric HTML entities, which render
      // identically in the browser and don't trip Astro's expression
      // parser -- but done here as a string-level pass over the already-
      // serialized HTML, split around <script>/<style> blocks (which,
      // unlike arbitrary divs, never nest, so a non-greedy tag-to-matching-
      // close-tag split is reliable). An earlier attempt escaped text nodes
      // in the cheerio DOM directly, but cheerio's own serializer re-
      // escapes the literal `&` that introduces each entity when it writes
      // `$.html()`, turning `&#123;` into `&amp;#123;` -- which a browser
      // renders as the literal text "&#123;", not "{". Those two tags carry
      // real, unescaped JS/CSS (Astro treats their contents as raw via
      // is:inline/is:global below), so escaping braces there would corrupt
      // the very scripts/styles this format depends on.
      html = html
        .split(/(<script[^>]*>[\s\S]*?<\/script>|<style[^>]*>[\s\S]*?<\/style>)/i)
        .map((segment) => {
          if (/^<(script|style)/i.test(segment)) return segment;
          return segment.replace(/{/g, '&#123;').replace(/}/g, '&#125;');
        })
        .join('');

      // Astro auto-scopes <style> and auto-bundles <script> tags by default
      // (rewriting selectors with a data-astro-cid-* attribute, splitting
      // scripts into separately-fetched ES modules). Both silently break
      // this vendored markup: scoping strips most of Framer's generated CSS
      // (the scoping attribute doesn't land on every element the selectors
      // target), and script bundling turns synchronous inline bootstrap
      // scripts into deferred modules. is:global / is:inline disable both,
      // shipping every tag exactly as captured. Only applies to whatever
      // <style> tags Pass 1 left in place (empty ones) — every non-empty
      // block was already pulled out and replaced with a frontmatter
      // import below.
      html = html.replace(/<style(?=[ >])/g, '<style is:global');
      html = html.replace(/<script(?=[ >])/g, '<script is:inline');

      // Neutralize hydration-resistant widgets (Framer's marketplace
      // cross-sell card, edit-bar iframe, and attribution badge; Webflow's
      // own "Made in Webflow" badge) with a small guard script rather than
      // trying to delete them from the markup: all of these get
      // unconditionally re-created by client-side JS on every page load
      // regardless of what ships in the server HTML. Confirmed live on two
      // separate platforms: a static #remove() deletes #__framer-editorbar
      // from the served Framer markup, but its own runtime re-inserts it as
      // a hidden iframe within a few hundred ms; .w-webflow-badge isn't even
      // present in Webflow's captured static HTML at all - webflow.js
      // injects it fresh at runtime, so there's nothing to statically
      // remove in the first place. Harmless no-op on sites from neither
      // platform - the observer just never finds a match.
      const guardTargets = [
        promoClass ? `.${promoClass}` : null,
        '[data-framercommerce-widget]',
        '#__framer-editorbar',
        '#__framer-editorbar-container',
        '#__framer-badge-container',
        '.w-webflow-badge',
      ].filter(Boolean) as string[];
      if (guardTargets.length > 0) {
        const selector = JSON.stringify(guardTargets.join(','));
        const guardScript = `<script is:inline>(function(){function h(el){el.remove()}function scan(){document.querySelectorAll(${selector}).forEach(h)}scan();new MutationObserver(scan).observe(document.documentElement,{childList:true,subtree:true})})();</script>`;
        html = html.replace('<head>', '<head>' + guardScript);
      }

      // GSAP-driven reveal animations (common in Webflow templates using
      // ScrollTrigger/IntersectionObserver-style "fade+slide up" entrance
      // effects) can get permanently stuck at their pre-reveal transform on
      // content that starts inside a hidden container -- e.g. a second tab
      // pane (display:none until clicked) whose items are never in the
      // viewport at animation-setup time. Confirmed live on a Webflow
      // template's "Sold" properties tab: the original site settles every
      // item's inline style to plain `translate3d(0px, 0px, 0px)` once its
      // reveal completes, but on the captured export, some items keep a
      // leftover `translate(0%, -50%)` term permanently stacked in front of
      // an otherwise-settled translate3d -- offsetting the element by half
      // its own height and clipping its top out of view. Deterministic
      // (same items every reload) and never self-corrects, even after a
      // long wait or a manual ScrollTrigger.refresh() -- something about
      // the export's load timing leaves those specific elements' reveal
      // permanently short of its final step, and nothing here can fix
      // Webflow's own bundled JS logic that got stuck.
      //
      // Patched with a narrowly-scoped runtime guard instead: watch for
      // style-attribute mutations (GSAP rewrites `style` on every animation
      // frame) and, the moment an element's inline style shows GSAP's own
      // `translate: none; rotate: none; scale: none;` marker (the CSS
      // Individual Transform Properties reset GSAP's CSSPlugin always
      // writes when it controls an element -- never present on a plain
      // CSS-authored transform, so this can't misfire on something like a
      // legitimate `.w-lightbox-tall`-style centering trick) together with
      // opacity:1 and a translate3d term already within 2px of zero (i.e.
      // the reveal has clearly finished, bar this one leftover term), strip
      // the stray percentage-based translate() and keep only the settled
      // translate3d. Firing exactly when that condition first becomes true
      // means a correctly-animating element is never touched mid-flight --
      // by definition its transform only reaches that combination once,
      // right when it would have settled on its own anyway.
      const stuckTransformGuard = `<script is:inline>(function(){function fix(el){var s=el.getAttribute('style')||'';if(s.indexOf('translate: none')===-1)return;if(s.indexOf('opacity: 1')===-1)return;var m=s.match(/transform:\\s*translate\\([\\d.]+%,\\s*-?[\\d.]+%\\)\\s*(translate3d\\([^)]*\\))/);if(!m)return;var c=m[1].match(/translate3d\\(([-\\d.]+)px,\\s*([-\\d.]+)px,\\s*([-\\d.]+)px\\)/);if(!c)return;if(Math.abs(parseFloat(c[1]))>2||Math.abs(parseFloat(c[2]))>2)return;el.style.transform=m[1]}function scan(){document.querySelectorAll('[style*="translate: none"]').forEach(fix)}scan();new MutationObserver(function(records){records.forEach(function(r){if(r.target.nodeType===1)fix(r.target)})}).observe(document.documentElement,{attributes:true,attributeFilter:['style'],subtree:true})})();</script>`;
      html = html.replace('<head>', '<head>' + stuckTransformGuard);

      // A DIFFERENT runtime artifact from the stuck-transform guard above:
      // some scroll/reflow-driven JS re-runs a text-splitting effect
      // (confirmed live: Webflow's own GSAP SplitText integration,
      // triggered on scroll) against an element it already split before,
      // without reverting first -- see `collapseSelfNestedSplit`'s doc
      // comment above for the full incident writeup and why this is
      // recursive self-nesting, not sibling duplication. Confirmed on
      // linoxa's home-one footer ("Stay connected with us",
      // "Architecture"): the live site settles to one
      // <span class="gsap_split_letter3"> per letter after scrolling to
      // it; the captured export settles to a nested nest of nearly
      // identical wrappers around it, every time, on a completely fresh
      // page load -- deterministic, not a byproduct of repeated testing
      // or a flaky download (confirmed via two independent from-scratch
      // crawls producing byte-identical JS assets, both reproducing the
      // exact same runtime duplication). Confirmed NOT baked into the
      // static export itself (the generated .astro source has exactly
      // one span per letter); this is the site's own bundled JS
      // re-splitting live, for reasons specific to this export's load
      // timing that nothing here can fix at the source. Visually:
      // roughly half a split-text heading's letters render permanently
      // invisible/offset, reading as a color/contrast bug rather than
      // the doubled, half-broken DOM it actually is.
      //
      // Patched with a MutationObserver running `collapseSelfNestedSplit`
      // on every element whose children changed.
      const splitDupeGuard = `<script is:inline>(function(){var collapse=${collapseSelfNestedSplit.toString()};new MutationObserver(function(records){var targets=new Set();records.forEach(function(r){if(r.type==='childList')targets.add(r.target)});targets.forEach(collapse)}).observe(document.documentElement,{childList:true,subtree:true})})();</script>`;
      html = html.replace('<head>', '<head>' + splitDupeGuard);

      // Frontmatter imports for the CSS blocks Pass 1 pulled out of this
      // page, in their ORIGINAL tag order (not grouped by scope) -- a page
      // that had global, then shared, then page-specific CSS in that
      // sequence gets imports in that same sequence, so Vite's cascade
      // ordering matches what the browser originally saw. Frontmatter must
      // be the very first thing in the file, before the <!DOCTYPE html>
      // this format always emits.
      if (styleTexts.length > 0) {
        const depth = filename.split('/').length; // pages/<...>/<file>.astro -> steps back to src/
        const upToSrc = '../'.repeat(depth);
        const importLines = styleTexts.map((text) => `import '${upToSrc}${styleFiles.get(hashOf(text))!.relPath}';`);
        html = `---\n${importLines.join('\n')}\n---\n${html}`;
      }

      const filePath = path.join(pagesDir, filename);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, html, 'utf-8');
      console.log(`        Generated src/pages/${filename}`);
    }
  },

  async assemble(
    outputDir: string,
    targetUrl: string,
    _originalHead: string,
    routes: string[],
    _runtimeScripts?: string[]
  ): Promise<void> {
    console.log('  [Assembler] Scaffolding Astro project...');

    let safePackageName = path.basename(outputDir).toLowerCase().replace(/[^a-z0-9._-]/g, '-') || 'uncage-astro-clone';
    safePackageName = safePackageName.replace(/^[^a-z0-9]+/, '') || 'uncage-astro-clone';

    // 1. package.json
    const pkg = {
      name: safePackageName,
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: {
        dev: 'astro dev',
        build: 'astro build',
        preview: 'astro preview',
      },
      dependencies: {
        astro: '^7.0.0',
      },
    };
    await fs.writeFile(path.join(outputDir, 'package.json'), JSON.stringify(pkg, null, 2));

    // 2. astro.config.mjs
    const astroConfig = `// @ts-check
import { defineConfig } from 'astro/config';

export default defineConfig({});
`;
    await fs.writeFile(path.join(outputDir, 'astro.config.mjs'), astroConfig);

    // 3. tsconfig.json
    const tsconfig = `{
  "extends": "astro/tsconfigs/strict",
  "include": [".astro/types.d.ts", "**/*"],
  "exclude": ["dist"]
}
`;
    await fs.writeFile(path.join(outputDir, 'tsconfig.json'), tsconfig);

    // 4. .gitignore
    const gitignore = `node_modules/
dist/
.astro/
.DS_Store
`;
    await fs.writeFile(path.join(outputDir, '.gitignore'), gitignore);

    // 5. README.md
    const routeList = routes
      .map((r) => `- \`${r === '/' || r === '/index' ? '/' : r}\` → \`src/pages/${routeToAstroFilename(r)}\``)
      .join('\n');
    const readme = `# Astro Website Clone

Cloned from ${targetUrl} with [uncage](https://github.com/Nightteye/uncage).

## Run it

\`\`\`bash
npm install
npm run dev
\`\`\`

## Routes

${routeList}

## Notes

Each page ships Framer's own captured markup (styles, runtime scripts, and
all) essentially verbatim. The \`is:global\` / \`is:inline\` directives on
every \`<style>\` / \`<script>\` tag are required for that to render
correctly — removing them re-enables Astro's default scoping/bundling, which
will visibly break the layout and/or any client-side interactivity.
`;
    await fs.writeFile(path.join(outputDir, 'README.md'), readme);

    // 6. Alias missing client-router chunks. Framer's client-side page
    // transition router does dynamic import(`./<hash>.mjs`) per route, but
    // the crawler saves the corresponding chunk under its real hashed
    // filename (`<hash>-<contenthash>.js`), not the bare `.mjs` name the
    // router expects at runtime — a 404 on every such reference (silently
    // falls back to a full page reload, but worth fixing when resolvable).
    const jsDir = path.join(outputDir, 'public', 'assets', 'js');
    try {
      const files = await fs.readdir(jsDir);
      const referenced = new Set<string>();
      for (const file of files) {
        if (!file.endsWith('.js')) continue;
        const content = await fs.readFile(path.join(jsDir, file), 'utf-8');
        for (const m of content.matchAll(/import\(`\.\/([^`]+\.mjs)`\)/g)) referenced.add(m[1]!);
        for (const m of content.matchAll(/import\("\.\/([^"]+\.mjs)"\)/g)) referenced.add(m[1]!);
      }
      let aliased = 0;
      for (const mjsName of referenced) {
        const base = mjsName.slice(0, -4);
        const match = files.find((f) => f.startsWith(base + '-') && f.endsWith('.js'));
        if (!match) continue;
        const dest = path.join(jsDir, mjsName);
        try {
          await fs.access(dest);
        } catch {
          await fs.copyFile(path.join(jsDir, match), dest);
          aliased++;
        }
      }
      if (aliased > 0) {
        console.log(`  [Assembler] Aliased ${aliased} client-router chunk(s) for ./<hash>.mjs imports`);
      }
    } catch {
      // No JS assets directory (e.g. --skip-deps or a purely static template) — nothing to alias.
    }

    // 7. Remove the extractor's raw per-page HTML dumps (`captured-raw*.html`
    // at the project root). They exist purely as a crawl-time debug artifact
    // — the React formats read them back once to synthesize shared
    // breakpoint CSS, but this format never touches them, and Astro's
    // router only looks inside src/pages/ anyway, so they'd otherwise just
    // sit there as dead weight (routinely several MB, comparable to the
    // entire src/ directory) with zero purpose in the shipped project.
    try {
      const rootFiles = await fs.readdir(outputDir);
      const rawFiles = rootFiles.filter((f) => f.startsWith('captured-raw') && f.endsWith('.html'));
      for (const f of rawFiles) {
        await fs.unlink(path.join(outputDir, f));
      }
      if (rawFiles.length > 0) {
        console.log(`  [Assembler] Removed ${rawFiles.length} captured-raw*.html debug artifact(s)`);
      }
    } catch {
      // Best-effort cleanup; a stray debug file left behind isn't worth failing the export over.
    }

    console.log('  [Assembler] Astro project scaffolded: package.json, astro.config.mjs, tsconfig.json, README.md');
  },
};
