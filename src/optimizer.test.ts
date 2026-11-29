import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { optimizeExtractedCss, repairCssTypos } from './optimizer.js';

describe('CSS typo repair', () => {
  it('removes the stray colon in transition lists and leaves valid CSS alone', () => {
    expect(repairCssTypos('a{transition:color .35s,:background .35s,box-shadow .35s}'))
      .toBe('a{transition:color .35s, background .35s,box-shadow .35s}');
    const valid = 'a{transition:color .3s,background .3s} b:hover{color:red} c{background:url(x.png)}';
    expect(repairCssTypos(valid)).toBe(valid);
  });
});

describe('CSS optimization', () => {
  it('preserves runtime selectors by default and removes unused ones only when requested', async () => {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'uncage-css-'));
    const cssDir = path.join(outputDir, 'public', 'assets', 'css');
    const jsDir = path.join(outputDir, 'public', 'assets', 'js');
    const stylesheet = path.join(cssDir, 'site.css');
    const originalCss = ':root { --brand: #abcdef; } .present { color: red; } .dynamic-only { color: var(--brand); } .unused { color: green; }';
    try {
      await fs.mkdir(cssDir, { recursive: true });
      await fs.mkdir(jsDir, { recursive: true });
      await fs.writeFile(stylesheet, originalCss);
      await fs.writeFile(path.join(jsDir, 'app.js'), 'element.classList.add("dynamic-only")');
      const pages = { '/index': '<html><body class="present"></body></html>' };

      await optimizeExtractedCss(outputDir, pages);
      const preserved = await fs.readFile(stylesheet, 'utf-8');
      expect(preserved).toContain('.dynamic-only');
      expect(preserved).toContain('.unused');
      expect(preserved).toContain('--brand');
      expect(preserved).toContain('var(--brand)');

      await fs.writeFile(stylesheet, originalCss);
      await optimizeExtractedCss(outputDir, pages, true);
      const purged = await fs.readFile(stylesheet, 'utf-8');
      expect(purged).toContain('.present');
      expect(purged).toContain('.dynamic-only');
      expect(purged).not.toContain('.unused');
    } finally {
      await fs.rm(outputDir, { recursive: true, force: true });
    }
  });
});
