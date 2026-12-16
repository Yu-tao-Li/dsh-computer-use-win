// Pure declarative site recipe store & loopback HTTP handler.
//
// Security invariants:
//   - Pure declarative JSON only (manifest.json + optional README.md).
//   - Hard-rejects ANY .js/.mjs/.cjs/.ts/.wasm/.exe/.ps1/.bat/script files.
//   - Hard-rejects ANY symlink or Windows directory junction via lstat().isSymbolicLink().
//   - Precedence: overrides > installed > builtin, with lazy cached index.json.
//   - Read-only commands MUST NOT contain mutating steps (RECIPE_RISK_MISMATCH).
//   - extract fields restricted to SAFE_EXTRACT_ATTRS (never value/innerHTML/outerHTML/cookie).

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginDataRoot } from './data-paths.mjs';
import { classifyHostAddress } from './policy.mjs';
import { checkMaxDepth, exactKeys, readJsonBody } from './shared-utils.mjs';
import {
  assembleSafeQueryUrl,
  classifyStepSafety,
  isSensitiveQueryKey
} from './workflow-healing.mjs';

// Lazy loaders for heavy optional runtime dependencies (I4-R4 #4 cold-start savings
// & breaks circular static edge between learned-index.mjs and recipe-store.mjs).
let experienceModPromise = null;
async function loadWithLock() {
  experienceModPromise ??= import('./experience.mjs').catch((err) => {
    experienceModPromise = null;
    throw err;
  });
  return (await experienceModPromise).withLock;
}

let experienceLearnerModPromise = null;
async function loadIsTrustedLocalExperienceRequest() {
  experienceLearnerModPromise ??= import('./experience-learner.mjs').catch((err) => {
    experienceLearnerModPromise = null;
    throw err;
  });
  return (await experienceLearnerModPromise).isTrustedLocalExperienceRequest;
}

let learnedIndexModPromise = null;
async function loadSyncLearnedIndex() {
  learnedIndexModPromise ??= import('./learned-index.mjs').catch((err) => {
    learnedIndexModPromise = null;
    throw err;
  });
  return (await learnedIndexModPromise).syncLearnedIndex;
}

export const RECIPES_ROUTE = '/dsh-computer-use-win/api/recipes';
export const RECIPE_SCHEMA_VERSION = 'dsh-site-recipe/v1';
export const RECIPE_WARM_START_MAX_OUTLINE_CHARS = 600;

export const FORBIDDEN_RECIPE_EXT_RE =
  /\.(?:js|mjs|cjs|ts|tsx|jsx|wasm|exe|dll|ps1|bat|cmd|vbs|sh|py|rb|com|scr|msi)$/i;

export const SAFE_EXTRACT_ATTRS = Object.freeze(
  new Set(['text', 'href', 'aria-label', 'title', 'datetime'])
);

const SITE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const COMMAND_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PARAM_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ALLOWED_STEP_TYPES = new Set(['navigate', 'wait_for', 'extract', 'click', 'set_value', 'keypress', 'manual_barrier']);
const FORBIDDEN_STEP_KEYS = new Set(['value', 'rawValue', 'script', 'code', 'expression', 'eval', 'function']);
const ALLOWED_DIR_FILENAMES = new Set(['manifest.json', 'readme.md']);
// Local workspace file-log artifacts ignored ONLY in the repo's builtin layer (still never symlinks).
const BUILTIN_WORKSPACE_LOG_FILES = new Set(['file_log.md', 'file_index.json', 'file_history.jsonl', '.file-log.lock']);

const MAX_RECIPE_BYTES = 256 * 1024;
const MAX_REGULAR_BODY_BYTES = 64 * 1024;
const MAX_RECIPE_DEPTH = 24;
const MAX_RECIPE_STEPS = 50;
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEW_TOKENS = 64;
const RECIPE_PREVIEW_TOKEN_RE = /^wcu-recipe-preview-[a-f0-9]{48}$/;

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BUILTIN_DIR = path.resolve(MODULE_DIR, '..', 'recipes', 'builtin');

const defaultPreviewTokens = new Map();
const inFlightPreviewCommits = new Set();

const READ_ONLY_RISK = { readOnly: true, level: 'read', sideEffects: [] };
const mkSelectorBundle = (bestScore, entries) => ({
  version: 1,
  inShadowDom: false,
  shadowDepth: 0,
  bestScore,
  stability: 'high',
  fragile: false,
  entries: entries.map(([strategy, expr, score, unique]) => ({ strategy, expr, score, unique }))
});
const mkInvalidations = (extra = []) => [
  ...extra,
  { type: 'http_status', statuses: [403, 429, 503], reason: 'RATE_LIMITED_OR_BLOCKED' },
  { type: 'consecutive_failures', threshold: 3, action: 'mark_needs_recheck' }
];
const mkWikiSearchCmd = (origin, summary, aliases, sampleQuery, displayLabel, description) => ({
  summary,
  aliases,
  risk: { ...READ_ONLY_RISK, sideEffects: [] },
  sampleParams: { query: sampleQuery },
  parameters: {
    query: { type: 'string', displayLabel, description, required: true, minLength: 1, maxLength: 200 }
  },
  steps: [
    {
      type: 'navigate',
      urlTemplate: `${origin}/w/index.php`,
      origin,
      queryParams: [
        { name: 'search', paramKey: 'query', required: true, maxLen: 200 },
        { name: 'title', literal: 'Special:Search' },
        { name: 'fulltext', literal: '1' }
      ]
    },
    {
      type: 'wait_for',
      selector: 'ul.mw-search-results',
      selectorBundle: mkSelectorBundle(84, [
        ['css', 'ul.mw-search-results', 84, true],
        ['css', 'div.searchresults', 78, true],
        ['id', '#mw-content-text', 74, true]
      ]),
      timeoutMs: 8000
    },
    {
      type: 'extract',
      mode: 'list',
      containerSelector: 'li.mw-search-result',
      selectorBundle: mkSelectorBundle(82, [
        ['css', 'li.mw-search-result', 82, false],
        ['css', 'ul.mw-search-results > li', 76, false]
      ]),
      maxItems: 15,
      fields: {
        title: { selector: '.mw-search-result-heading a', attr: 'text', maxLen: 180 },
        url: { selector: '.mw-search-result-heading a', attr: 'href', sameOriginOnly: true },
        snippet: { selector: '.searchresult', attr: 'text', maxLen: 280 }
      }
    }
  ],
  successEvidence: [
    { type: 'url_prefix', urlPrefix: `${origin}/w/index.php` },
    { type: 'selector_present', selector: '#mw-content-text' }
  ],
  invalidationConditions: mkInvalidations()
});
const mkMdnSearchCmd = (langPath, summary, aliases, sampleQuery, displayLabel, description) => ({
  summary,
  aliases,
  risk: { ...READ_ONLY_RISK, sideEffects: [] },
  sampleParams: { query: sampleQuery },
  parameters: {
    query: { type: 'string', displayLabel, description, required: true, minLength: 1, maxLength: 160 }
  },
  steps: [
    {
      type: 'navigate',
      urlTemplate: `https://developer.mozilla.org/${langPath}/search`,
      origin: 'https://developer.mozilla.org',
      queryParams: [{ name: 'q', paramKey: 'query', required: true, maxLen: 160 }]
    },
    {
      type: 'wait_for',
      selector: 'ul.search-results-list',
      selectorBundle: mkSelectorBundle(84, [
        ['css', 'ul.search-results-list', 84, true],
        ['css', '.search-results', 78, true],
        ['css', 'main h2 a', 70, false]
      ]),
      timeoutMs: 8000
    },
    {
      type: 'extract',
      mode: 'list',
      containerSelector: 'ul.search-results-list > li',
      selectorBundle: mkSelectorBundle(82, [
        ['css', 'ul.search-results-list > li', 82, false],
        ['css', '.result-item', 76, false]
      ]),
      maxItems: 15,
      fields: {
        title: { selector: 'h2 a', attr: 'text', maxLen: 180 },
        url: { selector: 'h2 a', attr: 'href', sameOriginOnly: true },
        summary: { selector: 'p', attr: 'text', maxLen: 260 }
      }
    }
  ],
  successEvidence: [
    { type: 'url_prefix', urlPrefix: `https://developer.mozilla.org/${langPath}/search` },
    { type: 'selector_present', selector: 'main' }
  ],
  invalidationConditions: mkInvalidations()
});
const HF_EXTRACT_STEP = () => ({
  type: 'extract',
  mode: 'list',
  containerSelector: 'article.overview-card-wrapper',
  selectorBundle: mkSelectorBundle(82, [
    ['css', 'article.overview-card-wrapper', 82, false],
    ['css', 'main article', 74, false]
  ]),
  maxItems: 20,
  fields: {
    name: { selector: 'header h4', attr: 'text', maxLen: 160 },
    url: { selector: 'a[href]', attr: 'href', sameOriginOnly: true },
    meta: { selector: 'div', attr: 'text', maxLen: 220 }
  }
});

// Zero-risk read-only embedded builtin site recipes (strictly declarative JSON,
// no scripts, fixed https origins + pathPrefixes, SAFE_EXTRACT_ATTRS only).
export const EMBEDDED_BUILTIN_RECIPES = Object.freeze([
  Object.freeze({
    schemaVersion: 'dsh-site-recipe/v1',
    site: 'wikipedia-summary',
    version: '1.0.0',
    title: 'Wikipedia 百科检索与只读词条摘要提取',
    description: '在 en.wikipedia.org / zh.wikipedia.org 上按关键词检索或查看词条标题与首段摘要（纯声明式只读内置配方）。',
    author: 'builtin',
    license: 'MIT',
    match: {
      origins: ['https://en.wikipedia.org', 'https://zh.wikipedia.org'],
      domains: ['en.wikipedia.org', 'zh.wikipedia.org', 'wikipedia.org'],
      pathPrefixes: ['/w/index.php', '/wiki']
    },
    preconditions: {
      loginRequired: false,
      loggedInSignals: [],
      loggedOutSignals: [
        { type: 'text', contains: 'Too Many Requests', failReason: 'RATE_LIMITED_OR_BLOCKED' }
      ]
    },
    commands: {
      search: mkWikiSearchCmd(
        'https://en.wikipedia.org',
        '按关键词搜索英文 Wikipedia 词条列表并提取标题、摘要与同源链接',
        ['维基搜索', '查维基百科', 'wikipedia search', 'wiki search'],
        'Transformer (deep learning)',
        '检索词条',
        '要在 Wikipedia 中搜索的百科词条或主题关键词'
      ),
      article: {
        summary: '按标题直达英文 Wikipedia 词条页并提取主标题与导语摘要',
        aliases: ['维基词条', '百科正文', 'wikipedia article'],
        risk: { ...READ_ONLY_RISK, sideEffects: [] },
        sampleParams: { title: 'Computer_science' },
        parameters: {
          title: {
            type: 'string',
            displayLabel: '词条标题',
            description: '精确词条名称（空格可用下划线替代）',
            required: true,
            minLength: 1,
            maxLength: 160
          }
        },
        steps: [
          {
            type: 'navigate',
            urlTemplate: 'https://en.wikipedia.org/w/index.php',
            origin: 'https://en.wikipedia.org',
            queryParams: [{ name: 'title', paramKey: 'title', required: true, maxLen: 160 }]
          },
          {
            type: 'wait_for',
            selector: '#firstHeading',
            selectorBundle: mkSelectorBundle(88, [
              ['id', '#firstHeading', 88, true],
              ['css', 'h1.firstHeading', 80, true],
              ['id', '#mw-content-text', 75, true]
            ]),
            timeoutMs: 8000
          },
          {
            type: 'extract',
            mode: 'single',
            containerSelector: '#content',
            selectorBundle: mkSelectorBundle(85, [
              ['id', '#content', 85, true],
              ['css', 'main#content', 78, true],
              ['css', 'body', 60, true]
            ]),
            fields: {
              title: { selector: '#firstHeading', attr: 'text', maxLen: 180 },
              summary: { selector: '#mw-content-text p', attr: 'text', maxLen: 400 }
            }
          }
        ],
        successEvidence: [
          { type: 'url_prefix', urlPrefix: 'https://en.wikipedia.org/w/index.php' },
          { type: 'selector_present', selector: '#firstHeading' }
        ],
        invalidationConditions: mkInvalidations()
      },
      search_zh: mkWikiSearchCmd(
        'https://zh.wikipedia.org',
        '按关键词搜索中文维基百科词条列表并提取标题与摘要',
        ['中文维基', '查中文百科', 'zh wikipedia'],
        '人工智能',
        '中文检索词',
        '要在中文维基百科中检索的关键词'
      )
    }
  }),
  Object.freeze({
    schemaVersion: 'dsh-site-recipe/v1',
    site: 'pypi-package-meta',
    version: '1.0.0',
    title: 'PyPI Python 包检索与版本元数据提取',
    description: '在 pypi.org 上检索 Python 软件包，提取包名、最新版本号、发布时间与简介（纯声明式只读内置配方）。',
    author: 'builtin',
    license: 'MIT',
    match: {
      origins: ['https://pypi.org'],
      domains: ['pypi.org'],
      pathPrefixes: ['/search', '/project']
    },
    preconditions: {
      loginRequired: false,
      loggedInSignals: [],
      loggedOutSignals: [
        { type: 'text', contains: 'Client Challenge', failReason: 'CAPTCHA_CHALLENGE' }
      ]
    },
    commands: {
      search: {
        summary: '按关键词搜索 PyPI Python 包列表并提取包名、版本与简介',
        aliases: ['查Python包', '搜PyPI', 'pip包查询', 'pypi search'],
        risk: { ...READ_ONLY_RISK, sideEffects: [] },
        sampleParams: { query: 'fastapi' },
        parameters: {
          query: {
            type: 'string',
            displayLabel: 'Python 包关键词',
            description: '要在 PyPI 中检索的包名或功能关键词',
            required: true,
            minLength: 1,
            maxLength: 160
          },
          order: {
            type: 'string',
            displayLabel: '排序方式',
            description: '按相关性或最近更新排序',
            required: false,
            enum: ['', '-created', '-zscore'],
            default: ''
          }
        },
        steps: [
          {
            type: 'navigate',
            urlTemplate: 'https://pypi.org/search/',
            origin: 'https://pypi.org',
            queryParams: [
              { name: 'q', paramKey: 'query', required: true, maxLen: 160 },
              { name: 'o', paramKey: 'order', enum: ['', '-created', '-zscore'], default: '' }
            ]
          },
          {
            type: 'wait_for',
            selector: 'ul[aria-label="Search results"]',
            selectorBundle: mkSelectorBundle(88, [
              ['aria', 'ul[aria-label="Search results"]', 88, true],
              ['css', 'a.package-snippet', 78, false],
              ['css', 'main .left-layout__main', 70, true]
            ]),
            timeoutMs: 8000
          },
          {
            type: 'extract',
            mode: 'list',
            containerSelector: 'ul[aria-label="Search results"] > li',
            selectorBundle: mkSelectorBundle(84, [
              ['css', 'ul[aria-label="Search results"] > li', 84, false],
              ['css', 'main ul > li', 66, false]
            ]),
            maxItems: 20,
            fields: {
              name: { selector: '.package-snippet__name', attr: 'text', maxLen: 120 },
              version: { selector: '.package-snippet__version', attr: 'text', maxLen: 48 },
              released: { selector: '.package-snippet__created time', attr: 'datetime', maxLen: 48 },
              summary: { selector: '.package-snippet__description', attr: 'text', maxLen: 260 },
              url: { selector: 'a.package-snippet', attr: 'href', sameOriginOnly: true }
            }
          }
        ],
        successEvidence: [
          { type: 'url_prefix', urlPrefix: 'https://pypi.org/search/' },
          { type: 'selector_present', selector: 'ul[aria-label="Search results"]' }
        ],
        invalidationConditions: mkInvalidations([
          { type: 'selector_present', selector: 'iframe[src*="captcha" i]', reason: 'CAPTCHA_CHALLENGE' }
        ])
      }
    }
  }),
  Object.freeze({
    schemaVersion: 'dsh-site-recipe/v1',
    site: 'npm-package-meta',
    version: '1.0.0',
    title: 'npm 软件包检索与只读元数据提取',
    description: '在 www.npmjs.com 上检索 Node.js / 前端软件包，提取包名、简介与同源详情链接（纯声明式只读内置配方）。',
    author: 'builtin',
    license: 'MIT',
    match: {
      origins: ['https://www.npmjs.com'],
      domains: ['www.npmjs.com', 'npmjs.com'],
      pathPrefixes: ['/search', '/package']
    },
    preconditions: {
      loginRequired: false,
      loggedInSignals: [],
      loggedOutSignals: [
        { type: 'text', contains: 'Verify you are human', failReason: 'CAPTCHA_CHALLENGE' }
      ]
    },
    commands: {
      search: {
        summary: '按关键词搜索 npm 软件包列表并提取名称、简介与链接',
        aliases: ['查npm包', '搜npm', 'node包查询', 'npm search'],
        risk: { ...READ_ONLY_RISK, sideEffects: [] },
        sampleParams: { query: 'vite' },
        parameters: {
          query: {
            type: 'string',
            displayLabel: 'npm 包关键词',
            description: '要在 npmjs.com 中检索的包名或主题词',
            required: true,
            minLength: 1,
            maxLength: 160
          },
          ranking: {
            type: 'string',
            displayLabel: '排序偏好',
            description: '按综合、流行度、质量或维护度排序',
            required: false,
            enum: ['optimal', 'popularity', 'quality', 'maintenance'],
            default: 'optimal'
          }
        },
        steps: [
          {
            type: 'navigate',
            urlTemplate: 'https://www.npmjs.com/search',
            origin: 'https://www.npmjs.com',
            queryParams: [
              { name: 'q', paramKey: 'query', required: true, maxLen: 160 },
              { name: 'ranking', paramKey: 'ranking', enum: ['optimal', 'popularity', 'quality', 'maintenance'], default: 'optimal' }
            ]
          },
          {
            type: 'wait_for',
            selector: 'main section h3',
            selectorBundle: mkSelectorBundle(80, [
              ['css', 'main section h3', 80, false],
              ['css', 'a[href^="/package/"]', 78, false],
              ['css', 'main section', 70, false]
            ]),
            timeoutMs: 8000
          },
          {
            type: 'extract',
            mode: 'list',
            containerSelector: 'main section',
            selectorBundle: mkSelectorBundle(76, [
              ['css', 'main section', 76, false],
              ['css', 'section', 66, false]
            ]),
            maxItems: 20,
            fields: {
              name: { selector: 'h3', attr: 'text', maxLen: 140 },
              url: { selector: 'a[href^="/package/"]', attr: 'href', sameOriginOnly: true },
              summary: { selector: 'p', attr: 'text', maxLen: 260 }
            }
          }
        ],
        successEvidence: [
          { type: 'url_prefix', urlPrefix: 'https://www.npmjs.com/search' },
          { type: 'selector_present', selector: 'main section' }
        ],
        invalidationConditions: mkInvalidations([
          { type: 'selector_present', selector: 'iframe[src*="captcha" i]', reason: 'CAPTCHA_CHALLENGE' }
        ])
      }
    }
  }),
  Object.freeze({
    schemaVersion: 'dsh-site-recipe/v1',
    site: 'mdn-web-docs',
    version: '1.0.0',
    title: 'MDN Web Docs 官方文档检索与只读提取',
    description: '在 developer.mozilla.org 上按中英文关键词检索 Web API / HTML / CSS / JavaScript 文档条目（纯声明式只读内置配方）。',
    author: 'builtin',
    license: 'MIT',
    match: {
      origins: ['https://developer.mozilla.org'],
      domains: ['developer.mozilla.org'],
      pathPrefixes: ['/en-US/search', '/zh-CN/search', '/en-US/docs', '/zh-CN/docs']
    },
    preconditions: { loginRequired: false, loggedInSignals: [], loggedOutSignals: [] },
    commands: {
      search: mkMdnSearchCmd(
        'en-US',
        '按关键词搜索英文 MDN Web Docs 文档并提取标题、摘要与链接',
        ['查MDN', 'MDN文档', 'Web API文档', 'mdn search'],
        'AbortController',
        '文档关键词',
        '要查询的 Web API、CSS 属性或 JS 接口名称'
      ),
      search_zh: mkMdnSearchCmd(
        'zh-CN',
        '按关键词搜索中文 MDN Web Docs 文档并提取标题、摘要与链接',
        ['中文MDN', 'MDN中文文档', 'mdn zh'],
        'Promise',
        '中文文档关键词',
        '要在中文 MDN 文档中检索的关键词'
      )
    }
  }),
  Object.freeze({
    schemaVersion: 'dsh-site-recipe/v1',
    site: 'huggingface-models',
    version: '1.0.0',
    title: 'Hugging Face 模型库检索与热门趋势只读提取',
    description: '在 huggingface.co 上检索开源 AI 模型或查看热门趋势榜单，提取模型名、元数据与同源链接（纯声明式只读内置配方）。',
    author: 'builtin',
    license: 'MIT',
    match: {
      origins: ['https://huggingface.co'],
      domains: ['huggingface.co'],
      pathPrefixes: ['/models']
    },
    preconditions: {
      loginRequired: false,
      loggedInSignals: [],
      loggedOutSignals: [
        { type: 'text', contains: 'Rate limit reached', failReason: 'RATE_LIMITED_OR_BLOCKED' }
      ]
    },
    commands: {
      search: {
        summary: '按关键词搜索 Hugging Face 模型库并提取模型名称与元数据',
        aliases: ['查模型', '搜HuggingFace', '开源模型查询', 'hf models'],
        risk: { ...READ_ONLY_RISK, sideEffects: [] },
        sampleParams: { query: 'qwen', sort: 'trending' },
        parameters: {
          query: {
            type: 'string',
            displayLabel: '模型关键词',
            description: '要在 Hugging Face Models 中检索的模型名或组织名',
            required: true,
            minLength: 1,
            maxLength: 160
          },
          sort: {
            type: 'string',
            displayLabel: '排序方式',
            description: '按趋势、下载量、点赞数或最近更新排序',
            required: false,
            enum: ['trending', 'downloads', 'likes', 'modified'],
            default: 'trending'
          }
        },
        steps: [
          {
            type: 'navigate',
            urlTemplate: 'https://huggingface.co/models',
            origin: 'https://huggingface.co',
            queryParams: [
              { name: 'search', paramKey: 'query', required: true, maxLen: 160 },
              { name: 'sort', paramKey: 'sort', enum: ['trending', 'downloads', 'likes', 'modified'], default: 'trending' }
            ]
          },
          {
            type: 'wait_for',
            selector: 'article.overview-card-wrapper',
            selectorBundle: mkSelectorBundle(82, [
              ['css', 'article.overview-card-wrapper', 82, false],
              ['css', 'main article', 74, false],
              ['css', 'main h4', 66, false]
            ]),
            timeoutMs: 8000
          },
          HF_EXTRACT_STEP()
        ],
        successEvidence: [
          { type: 'url_prefix', urlPrefix: 'https://huggingface.co/models' },
          { type: 'selector_present', selector: 'main article' }
        ],
        invalidationConditions: mkInvalidations()
      },
      trending: {
        summary: '查看 Hugging Face 热门趋势模型榜单',
        aliases: ['热门AI模型', 'HF趋势', 'hugging face trending'],
        risk: { ...READ_ONLY_RISK, sideEffects: [] },
        sampleParams: { sort: 'trending' },
        parameters: {
          sort: {
            type: 'string',
            displayLabel: '榜单维度',
            required: false,
            enum: ['trending', 'downloads', 'likes', 'modified'],
            default: 'trending'
          }
        },
        steps: [
          {
            type: 'navigate',
            urlTemplate: 'https://huggingface.co/models',
            origin: 'https://huggingface.co',
            queryParams: [
              { name: 'sort', paramKey: 'sort', enum: ['trending', 'downloads', 'likes', 'modified'], default: 'trending' }
            ]
          },
          {
            type: 'wait_for',
            selector: 'article.overview-card-wrapper',
            selectorBundle: mkSelectorBundle(82, [
              ['css', 'article.overview-card-wrapper', 82, false],
              ['css', 'main article', 74, false]
            ]),
            timeoutMs: 8000
          },
          HF_EXTRACT_STEP()
        ],
        successEvidence: [
          { type: 'url_prefix', urlPrefix: 'https://huggingface.co/models' },
          { type: 'selector_present', selector: 'main article' }
        ],
        invalidationConditions: mkInvalidations()
      }
    }
  })
]);

const EMBEDDED_BUILTIN_BY_SITE = new Map(
  EMBEDDED_BUILTIN_RECIPES.map((manifest) => [manifest.site, manifest])
);

const stableJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item
  );

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

export const EMBEDDED_BUILTIN_RECIPES_STAMP = sha256Hex(stableJson(EMBEDDED_BUILTIN_RECIPES)).slice(0, 16);

export function resolveRecipeRoots(rootsOrEnv = {}) {
  const input = rootsOrEnv && typeof rootsOrEnv === 'object' ? rootsOrEnv : null;
  const hasAnyKey = Boolean(input && Object.keys(input).length > 0);
  const isOptions = Boolean(
    input && (
      !hasAnyKey ||
      (input.env !== undefined && typeof input.env === 'object') ||
      'dataDir' in input ||
      'pluginRoot' in input ||
      'builtinDir' in input ||
      'builtin' in input ||
      'installedDir' in input ||
      'installed' in input ||
      'overridesDir' in input ||
      'overrides' in input ||
      'indexFile' in input
    )
  );
  const env = isOptions ? (input.env ?? process.env) : (input ?? process.env);
  const envRecipesDir = typeof env?.WCU_RECIPES_DIR === 'string' && env.WCU_RECIPES_DIR.trim()
    ? env.WCU_RECIPES_DIR.trim()
    : null;
  const dataDir = (isOptions ? input.dataDir : undefined) ?? envRecipesDir ?? path.join(pluginDataRoot(env), 'recipes');
  const defaultBuiltin = isOptions && typeof input.pluginRoot === 'string' && input.pluginRoot.trim()
    ? path.resolve(input.pluginRoot.trim(), 'recipes', 'builtin')
    : DEFAULT_BUILTIN_DIR;
  return {
    builtinDir: (isOptions ? (input.builtinDir ?? input.builtin) : undefined) ?? defaultBuiltin,
    installedDir: (isOptions ? (input.installedDir ?? input.installed) : undefined) ?? path.join(dataDir, 'installed'),
    overridesDir: (isOptions ? (input.overridesDir ?? input.overrides) : undefined) ?? path.join(dataDir, 'overrides'),
    indexFile: (isOptions ? input.indexFile : undefined) ?? path.join(dataDir, 'index.json')
  };
}

// ---------------------------------------------------------------------------
// Filesystem safety checks (strict symlink/junction & script rejection)
// ---------------------------------------------------------------------------

async function assertNotSymlinkIfExists(targetPath) {
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw Error(`RECIPE_UNSAFE_CONTENT: symbolic link or directory junction is forbidden (${path.basename(targetPath)}).`);
  }
  return info;
}

async function scanRecipeDirSafe(dirPath, depth = 0, { allowBuiltinWorkspaceLogs = false } = {}) {
  if (depth > 4) {
    throw Error('RECIPE_UNSAFE_CONTENT: recipe directory nesting is too deep.');
  }
  const dirInfo = await assertNotSymlinkIfExists(dirPath);
  if (!dirInfo || !dirInfo.isDirectory()) {
    throw Error('RECIPE_NOT_FOUND: recipe directory does not exist.');
  }
  const entries = await readdir(dirPath);
  let manifestPath = null;
  for (const name of entries) {
    const full = path.join(dirPath, name);
    const info = await assertNotSymlinkIfExists(full);
    if (!info) continue;
    if (FORBIDDEN_RECIPE_EXT_RE.test(name)) {
      throw Error(`RECIPE_UNSAFE_CONTENT: executable or script file "${name}" is forbidden in recipes.`);
    }
    if (info.isDirectory()) {
      throw Error(`RECIPE_UNSAFE_CONTENT: unexpected subdirectory "${name}" inside recipe directory.`);
    }
    if (!info.isFile()) {
      throw Error(`RECIPE_UNSAFE_CONTENT: non-regular file "${name}" is forbidden in recipes.`);
    }
    const lower = name.toLowerCase();
    if (allowBuiltinWorkspaceLogs && BUILTIN_WORKSPACE_LOG_FILES.has(lower)) {
      continue;
    }
    if (!ALLOWED_DIR_FILENAMES.has(lower)) {
      throw Error(`RECIPE_UNSAFE_CONTENT: unsupported file "${name}" in recipe directory; only manifest.json and README.md are allowed.`);
    }
    if (name === 'manifest.json') {
      if (info.size > MAX_RECIPE_BYTES) {
        throw Error('RECIPE_INVALID: manifest.json exceeds 256 KiB.');
      }
      manifestPath = full;
    }
  }
  if (!manifestPath) {
    throw Error('RECIPE_NOT_FOUND: manifest.json not found in recipe directory.');
  }
  return manifestPath;
}

async function readRegularJsonFile(filePath) {
  const info = await assertNotSymlinkIfExists(filePath);
  if (!info || !info.isFile()) {
    throw Error('RECIPE_NOT_FOUND: recipe manifest file not found.');
  }
  if (info.size > MAX_RECIPE_BYTES) {
    throw Error('RECIPE_INVALID: manifest.json exceeds 256 KiB.');
  }
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(MAX_RECIPE_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_RECIPE_BYTES) {
      throw Error('RECIPE_INVALID: manifest file changed while reading.');
    }
    try {
      return JSON.parse(buf.subarray(0, bytesRead).toString('utf8'));
    } catch {
      throw Error('RECIPE_INVALID: malformed JSON in manifest.json.');
    }
  } finally {
    await handle.close();
  }
}

async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.recipe-${randomUUID()}.tmp`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > MAX_RECIPE_BYTES) {
    throw Error('RECIPE_INVALID: recipe file exceeds 256 KiB.');
  }
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, filePath);
  } finally {
    await unlink(tmp).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
  }
}

// ---------------------------------------------------------------------------
// Manifest validation (strict origins, readOnly consistency, safe extract)
// ---------------------------------------------------------------------------

export function isDisallowedRecipeHost(hostname) {
  const raw = String(hostname ?? '').trim().toLowerCase();
  if (!raw || raw.includes('*') || /\s/.test(raw) || CONTROL_CHAR_RE.test(raw)) return true;

  // Canonicalize non-standard numeric IPv4 (decimal/hex/octal/shorthand) & IPv6 brackets via WHATWG URL.
  let canonical = raw;
  try {
    const u = new URL(`http://${raw.includes(':') && !raw.startsWith('[') ? `[${raw}]` : raw}/`);
    canonical = u.hostname.toLowerCase();
  } catch {
    // Keep raw for classification below
  }

  const h = canonical.replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
  if (!h || h.includes('*')) return true;

  const info = classifyHostAddress(canonical);
  if (info.local || info.metadata || info.privateNet) return true;

  // Block CGNAT (100.64.0.0/10), IPv6 multicast (ff00::/8), and internal/link-local host suffixes.
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
  if (/^ff[0-9a-f]{2}:/i.test(h)) return true;
  if (h === 'metadata.internal' || h.endsWith('.internal') || h.endsWith('.local')) return true;

  return false;
}

function validateOriginString(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('*')) {
    throw Error(`RECIPE_ORIGIN_MISMATCH: invalid or wildcard origin "${String(raw)}".`);
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw Error(`RECIPE_ORIGIN_MISMATCH: malformed origin "${raw}".`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Error(`RECIPE_ORIGIN_MISMATCH: only http/https origins are allowed ("${raw}").`);
  }
  if (u.origin !== raw || u.username || u.password || u.pathname !== '/' || u.search || u.hash) {
    throw Error(`RECIPE_ORIGIN_MISMATCH: origin must be canonical scheme://host[:port] ("${raw}").`);
  }
  if (isDisallowedRecipeHost(u.hostname)) {
    throw Error(`RECIPE_ORIGIN_MISMATCH: loopback, private network, or metadata origin "${raw}" is forbidden in recipes.`);
  }
  return u.origin;
}

export function normalizePathPrefix(rawPrefix) {
  const raw = String(rawPrefix ?? '').trim();
  if (!raw) return '';
  const withLead = raw.startsWith('/') ? raw : `/${raw}`;
  if (withLead === '/') return '/';
  return withLead.replace(/\/+$/, '') || '/';
}

export function matchesPathPrefix(pathname, prefix) {
  const normPrefix = normalizePathPrefix(prefix);
  if (!normPrefix) return false;
  const normPath = String(pathname ?? '');
  if (!normPath.startsWith('/')) return false;
  if (normPrefix === '/') return true;
  return normPath === normPrefix || normPath.startsWith(`${normPrefix}/`);
}

export function matchesPathPrefixes(pathname, pathPrefixes) {
  if (!Array.isArray(pathPrefixes) || pathPrefixes.length === 0) return true;
  return pathPrefixes.some((p) => matchesPathPrefix(pathname, p));
}

export function checkRecipeUrlScope(rawUrl, allowedOrigins, pathPrefixes) {
  let u;
  try {
    u = new URL(String(rawUrl ?? ''));
  } catch {
    return { ok: false, reason: 'origin_mismatch', actualOrigin: '', actualPath: '' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: 'origin_mismatch', actualOrigin: u.origin, actualPath: u.pathname };
  }
  if (isDisallowedRecipeHost(u.hostname)) {
    return { ok: false, reason: 'origin_mismatch', actualOrigin: u.origin, actualPath: u.pathname };
  }
  const originsSet = allowedOrigins instanceof Set
    ? allowedOrigins
    : new Set(Array.isArray(allowedOrigins) ? allowedOrigins : []);
  if (!originsSet.has(u.origin)) {
    return { ok: false, reason: 'origin_mismatch', actualOrigin: u.origin, actualPath: u.pathname };
  }
  if (!matchesPathPrefixes(u.pathname, pathPrefixes)) {
    return { ok: false, reason: 'path_mismatch', actualOrigin: u.origin, actualPath: u.pathname };
  }
  return { ok: true, actualOrigin: u.origin, actualPath: u.pathname };
}

function validatePathPrefixString(raw) {
  if (typeof raw !== 'string' || !raw.trim() || CONTROL_CHAR_RE.test(raw) || raw.length > 200) {
    throw Error(`RECIPE_INVALID: invalid pathPrefix "${String(raw)}".`);
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) {
    throw Error(`RECIPE_INVALID: pathPrefix must start with "/" and exclude query/hash ("${trimmed}").`);
  }
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw Error(`RECIPE_INVALID: pathPrefix must not contain dot segments ("${trimmed}").`);
  }
  return normalizePathPrefix(trimmed);
}

function parseStepUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl ?? ''));
  } catch {
    throw Error(`RECIPE_ORIGIN_MISMATCH: invalid step URL "${String(rawUrl)}".`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Error(`RECIPE_ORIGIN_MISMATCH: unsupported step URL protocol "${u.protocol}".`);
  }
  if (isDisallowedRecipeHost(u.hostname)) {
    throw Error(`RECIPE_ORIGIN_MISMATCH: loopback, private network, or metadata step URL "${rawUrl}" is forbidden.`);
  }
  return u;
}

function validateStepUrlScope(rawUrl, fieldName, allowedOrigins, pathPrefixes, idx) {
  const u = parseStepUrl(rawUrl);
  if (!allowedOrigins.has(u.origin)) {
    throw Error(`RECIPE_ORIGIN_MISMATCH: step ${idx + 1} ${fieldName} origin "${u.origin}" is not in match.origins.`);
  }
  if (!matchesPathPrefixes(u.pathname, pathPrefixes)) {
    throw Error(`RECIPE_PATH_MISMATCH: step ${idx + 1} ${fieldName} path "${u.pathname}" is outside match.pathPrefixes.`);
  }
  return u;
}

function validateSelectorBundleSpec(bundle, idx, label = 'selectorBundle') {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw Error(`RECIPE_INVALID: step ${idx + 1} ${label} must be an object.`);
  }
  for (const k of Object.keys(bundle)) {
    if (FORBIDDEN_STEP_KEYS.has(k)) {
      throw Error(`RECIPE_UNSAFE_CONTENT: forbidden field "${k}" in step ${idx + 1} ${label}.`);
    }
  }
  if (!Array.isArray(bundle.entries) || bundle.entries.length === 0 || bundle.entries.length > 12) {
    throw Error(`RECIPE_INVALID: step ${idx + 1} ${label}.entries must contain 1..12 entries.`);
  }
  for (const entry of bundle.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw Error(`RECIPE_INVALID: step ${idx + 1} ${label} entry must be an object.`);
    }
    for (const k of Object.keys(entry)) {
      if (FORBIDDEN_STEP_KEYS.has(k)) {
        throw Error(`RECIPE_UNSAFE_CONTENT: forbidden field "${k}" in step ${idx + 1} ${label} entry.`);
      }
    }
    if (typeof entry.expr !== 'string' || !entry.expr.trim() || entry.expr.length > 300 || CONTROL_CHAR_RE.test(entry.expr)) {
      throw Error(`RECIPE_INVALID: step ${idx + 1} ${label} entry requires a valid expr.`);
    }
  }
}

export function collectRecipeStepSelectors(step) {
  const seen = new Set();
  const entries = [];
  const cssSelectors = [];
  const push = (expr, strategy = 'css', score = 100) => {
    const trimmed = String(expr ?? '').trim();
    if (!trimmed || trimmed.length > 300 || CONTROL_CHAR_RE.test(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    const isDirectCss = !/^(?:xpath\/|aria\/|pierce\/|text[=/]|\/\/)/i.test(trimmed) && !trimmed.includes('>>>');
    entries.push({ expr: trimmed, strategy, score, isDirectCss });
    if (isDirectCss) cssSelectors.push(trimmed);
  };
  const primary = step?.type === 'extract' ? (step.containerSelector ?? step.selector) : step?.selector;
  if (typeof primary === 'string' && primary.trim()) {
    push(primary, 'primary', 100);
  }
  const bundle = step?.selectorBundle;
  if (bundle && typeof bundle === 'object' && Array.isArray(bundle.entries)) {
    const sorted = [...bundle.entries].sort((a, b) => (Number(b?.score) || 0) - (Number(a?.score) || 0));
    for (const item of sorted) {
      if (item && typeof item.expr === 'string') {
        push(item.expr, String(item.strategy || 'css'), Number(item.score) || 50);
      }
    }
  }
  return { primary: entries[0]?.expr ?? '', entries, cssSelectors };
}

export function evaluateRecipePreconditions(manifest, pageSnapshot = {}) {
  const pre = manifest?.preconditions && typeof manifest.preconditions === 'object' ? manifest.preconditions : {};
  const loggedOutSignals = Array.isArray(pre.loggedOutSignals) ? pre.loggedOutSignals : [];
  const loggedInSignals = Array.isArray(pre.loggedInSignals) ? pre.loggedInSignals : [];
  const pageText = String(pageSnapshot?.text ?? pageSnapshot?.bodyText ?? '');
  const pageTextLower = pageText.toLowerCase();
  const pageUrl = String(pageSnapshot?.url ?? '');
  const matchedSelectors = new Set(
    Array.isArray(pageSnapshot?.matchedSelectors) ? pageSnapshot.matchedSelectors.map((s) => String(s)) : []
  );

  for (const signal of loggedOutSignals) {
    if (!signal || typeof signal !== 'object') continue;
    const matched =
      (signal.type === 'text' && typeof signal.contains === 'string' && signal.contains && pageTextLower.includes(signal.contains.toLowerCase())) ||
      (signal.type === 'selector_present' && typeof signal.selector === 'string' && matchedSelectors.has(signal.selector)) ||
      (signal.type === 'url_prefix' && typeof signal.urlPrefix === 'string' && pageUrl.startsWith(signal.urlPrefix));
    if (matched) {
      const blockedReason = String(signal.failReason || signal.reason || 'RECIPE_PRECONDITION_FAILED');
      return {
        ok: false,
        blockedReason,
        matchedSignal: signal,
        recoveryHint:
          blockedReason === 'LOGIN_REQUIRED'
            ? 'Site requires login; complete sign-in manually or switch to snapshot observation.'
            : 'Site blocked or rate-limited automated recipe access; retry later or fall back to snapshot.'
      };
    }
  }

  if (pre.loginRequired === true && loggedInSignals.length > 0 && (pageText || matchedSelectors.size > 0 || pageUrl)) {
    const anyLoggedIn = loggedInSignals.some((signal) => {
      if (!signal || typeof signal !== 'object') return false;
      if (signal.type === 'text' && typeof signal.contains === 'string' && signal.contains) {
        return pageTextLower.includes(signal.contains.toLowerCase());
      }
      if (signal.type === 'selector_present' && typeof signal.selector === 'string') {
        return matchedSelectors.has(signal.selector);
      }
      if (signal.type === 'url_prefix' && typeof signal.urlPrefix === 'string') {
        return pageUrl.startsWith(signal.urlPrefix);
      }
      return false;
    });
    if (!anyLoggedIn) {
      return {
        ok: false,
        blockedReason: 'LOGIN_REQUIRED',
        matchedSignal: null,
        recoveryHint: 'Recipe requires an authenticated session; sign in before retrying.'
      };
    }
  }

  return { ok: true, blockedReason: null, matchedSignal: null, recoveryHint: null };
}

export function evaluateRecipeInvalidation(commandSpec, observation = {}) {
  const rules = Array.isArray(commandSpec?.invalidationConditions) ? commandSpec.invalidationConditions : [];
  const matchedSelectors = new Set(
    Array.isArray(observation?.matchedSelectors) ? observation.matchedSelectors.map((s) => String(s)) : []
  );
  const httpStatus = Number.isInteger(observation?.httpStatus) ? observation.httpStatus : null;
  const consecutiveFailures = Number.isInteger(observation?.consecutiveFailures) ? observation.consecutiveFailures : 0;

  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    if (rule.type === 'selector_present' && typeof rule.selector === 'string' && matchedSelectors.has(rule.selector)) {
      const reason = String(rule.reason || 'RECIPE_INVALIDATED');
      return {
        invalidated: true,
        reason,
        action: String(rule.action || 'handoff_or_fallback'),
        needsRecheck: rule.action === 'mark_needs_recheck',
        recoveryHint:
          reason === 'CAPTCHA_CHALLENGE'
            ? 'CAPTCHA challenge detected; hand off to the user for manual verification.'
            : 'Invalidation selector matched; inspect the live page with snapshot.'
      };
    }
    if (rule.type === 'http_status' && httpStatus !== null && Array.isArray(rule.statuses) && rule.statuses.includes(httpStatus)) {
      const reason = String(rule.reason || 'RATE_LIMITED_OR_BLOCKED');
      return {
        invalidated: true,
        reason,
        action: String(rule.action || 'backoff_or_fallback'),
        needsRecheck: rule.action === 'mark_needs_recheck',
        recoveryHint: `Site returned HTTP ${httpStatus}; back off before retrying or fall back to snapshot.`
      };
    }
    if (rule.type === 'consecutive_failures' && Number.isInteger(rule.threshold) && rule.threshold > 0 && consecutiveFailures >= rule.threshold) {
      return {
        invalidated: true,
        reason: String(rule.reason || 'RECIPE_CONSECUTIVE_FAILURES'),
        action: String(rule.action || 'mark_needs_recheck'),
        needsRecheck: true,
        recoveryHint: 'Recipe failed repeatedly; mark needsRecheck and inspect selector drift.'
      };
    }
  }
  return { invalidated: false, reason: null, action: null, needsRecheck: false, recoveryHint: null };
}

function validateRecipeStep(step, cmdRisk, allowedOrigins, pathPrefixes, idx) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    throw Error(`RECIPE_INVALID: step ${idx + 1} must be an object.`);
  }
  for (const k of Object.keys(step)) {
    if (FORBIDDEN_STEP_KEYS.has(k)) {
      throw Error(`RECIPE_UNSAFE_CONTENT: forbidden step field "${k}" at step ${idx + 1}.`);
    }
  }
  if (!ALLOWED_STEP_TYPES.has(step.type)) {
    throw Error(`RECIPE_INVALID: unsupported step type "${String(step.type)}" at step ${idx + 1}.`);
  }

  // Enforce readOnly consistency
  if (cmdRisk.readOnly === true) {
    if (step.type === 'set_value' || step.type === 'keypress') {
      throw Error(`RECIPE_RISK_MISMATCH: readOnly command cannot contain "${step.type}" at step ${idx + 1}.`);
    }
    if (step.type === 'click') {
      if (step.mutatesState !== false || step.actionIntent !== 'readonly_nav' || classifyStepSafety(step) !== 'readonly_nav') {
        throw Error(`RECIPE_RISK_MISMATCH: readOnly command contains non-readonly click at step ${idx + 1}.`);
      }
    }
  }

  // Enforce origin & path-segment boundary membership on every URL-bearing field
  if (step.origin !== undefined) {
    if (!allowedOrigins.has(step.origin)) {
      throw Error(`RECIPE_ORIGIN_MISMATCH: step ${idx + 1} origin "${step.origin}" is not in match.origins.`);
    }
  }
  if (step.urlTemplate !== undefined) {
    validateStepUrlScope(step.urlTemplate, 'urlTemplate', allowedOrigins, pathPrefixes, idx);
  }
  if (step.urlPrefix !== undefined) {
    validateStepUrlScope(step.urlPrefix, 'urlPrefix', allowedOrigins, pathPrefixes, idx);
  }
  if (step.expectedRoute !== undefined) {
    validateStepUrlScope(step.expectedRoute, 'expectedRoute', allowedOrigins, pathPrefixes, idx);
  }

  if (step.type === 'navigate') {
    if (typeof step.urlTemplate !== 'string' || !step.urlTemplate.trim()) {
      throw Error(`RECIPE_INVALID: navigate step ${idx + 1} requires urlTemplate.`);
    }
    if (Array.isArray(step.queryParams)) {
      for (const qp of step.queryParams) {
        if (!qp || typeof qp !== 'object') throw Error(`RECIPE_INVALID: invalid queryParams at step ${idx + 1}.`);
        if (isSensitiveQueryKey(qp.name) || (qp.paramKey && isSensitiveQueryKey(qp.paramKey))) {
          throw Error(`RECIPE_UNSAFE_CONTENT: sensitive query parameter "${qp.name || qp.paramKey}" is forbidden.`);
        }
      }
    }
  }

  if (step.selectorBundle !== undefined) {
    validateSelectorBundleSpec(step.selectorBundle, idx, 'selectorBundle');
  }

  if (step.type === 'wait_for') {
    const hasSelector = typeof step.selector === 'string' && step.selector.trim().length > 0;
    const hasBundle = Boolean(step.selectorBundle && Array.isArray(step.selectorBundle.entries) && step.selectorBundle.entries.length > 0);
    const hasUrlPrefix = typeof step.urlPrefix === 'string' && step.urlPrefix.trim().length > 0;
    if (!hasSelector && !hasBundle && !hasUrlPrefix) {
      throw Error(`RECIPE_INVALID: wait_for step ${idx + 1} requires selector or urlPrefix.`);
    }
    if (hasSelector && (step.selector.length > 300 || CONTROL_CHAR_RE.test(step.selector))) {
      throw Error(`RECIPE_INVALID: wait_for step ${idx + 1} selector is invalid.`);
    }
  }

  if (step.type === 'extract') {
    if (!['single', 'list'].includes(step.mode)) {
      throw Error(`RECIPE_INVALID: extract step ${idx + 1} mode must be "single" or "list".`);
    }
    const container = step.containerSelector ?? step.selector;
    if (typeof container !== 'string' || !container.trim() || container.length > 300 || CONTROL_CHAR_RE.test(container)) {
      throw Error(`RECIPE_INVALID: extract step ${idx + 1} requires a valid containerSelector.`);
    }
    if (step.maxItems !== undefined && (!Number.isInteger(step.maxItems) || step.maxItems < 1 || step.maxItems > 100)) {
      throw Error(`RECIPE_INVALID: extract step ${idx + 1} maxItems must be 1..100.`);
    }
    if (!step.fields || typeof step.fields !== 'object' || Array.isArray(step.fields) || !Object.keys(step.fields).length) {
      throw Error(`RECIPE_INVALID: extract step ${idx + 1} requires non-empty fields.`);
    }
    for (const [fieldName, fieldSpec] of Object.entries(step.fields)) {
      if (!PARAM_KEY_RE.test(fieldName)) {
        throw Error(`RECIPE_INVALID: invalid extract field name "${fieldName}".`);
      }
      if (!fieldSpec || typeof fieldSpec !== 'object' || Array.isArray(fieldSpec)) {
        throw Error(`RECIPE_INVALID: invalid extract field spec for "${fieldName}".`);
      }
      if (typeof fieldSpec.selector !== 'string' || !fieldSpec.selector.trim() || fieldSpec.selector.length > 300) {
        throw Error(`RECIPE_INVALID: invalid selector in extract field "${fieldName}".`);
      }
      if (!SAFE_EXTRACT_ATTRS.has(String(fieldSpec.attr ?? ''))) {
        throw Error(`RECIPE_UNSAFE_CONTENT: forbidden extract attribute "${String(fieldSpec.attr)}" in field "${fieldName}".`);
      }
    }
  }
}

export function validateRecipeManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('RECIPE_INVALID: manifest must be a JSON object.');
  }
  checkMaxDepth(raw, MAX_RECIPE_DEPTH, `RECIPE_INVALID: manifest exceeds max JSON nesting depth (${MAX_RECIPE_DEPTH}).`);
  if (raw.schemaVersion !== RECIPE_SCHEMA_VERSION) {
    throw Error(`RECIPE_INVALID: schemaVersion must be "${RECIPE_SCHEMA_VERSION}".`);
  }
  if (typeof raw.site !== 'string' || !SITE_ID_RE.test(raw.site)) {
    throw Error('RECIPE_INVALID: invalid site identifier.');
  }
  if (typeof raw.version !== 'string' || !raw.version.trim() || raw.version.length > 32 || CONTROL_CHAR_RE.test(raw.version)) {
    throw Error('RECIPE_INVALID: invalid version string.');
  }
  if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 160 || CONTROL_CHAR_RE.test(raw.title)) {
    throw Error('RECIPE_INVALID: invalid title.');
  }
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 500 || CONTROL_CHAR_RE.test(raw.description))) {
    throw Error('RECIPE_INVALID: invalid description.');
  }

  if (!raw.match || typeof raw.match !== 'object' || Array.isArray(raw.match)) {
    throw Error('RECIPE_INVALID: match object is required.');
  }
  if (!Array.isArray(raw.match.origins) || raw.match.origins.length === 0) {
    throw Error('RECIPE_INVALID: match.origins must be a non-empty array.');
  }
  const origins = raw.match.origins.map(validateOriginString);
  const allowedOrigins = new Set(origins);

  if (!Array.isArray(raw.match.domains) || raw.match.domains.length === 0) {
    throw Error('RECIPE_INVALID: match.domains must be a non-empty array.');
  }
  for (const d of raw.match.domains) {
    if (typeof d !== 'string' || !DOMAIN_RE.test(d.toLowerCase())) {
      throw Error(`RECIPE_INVALID: invalid domain "${String(d)}".`);
    }
    if (isDisallowedRecipeHost(d)) {
      throw Error(`RECIPE_ORIGIN_MISMATCH: loopback, private network, or metadata domain "${d}" is forbidden in recipes.`);
    }
  }
  let pathPrefixes = [];
  if (raw.match.pathPrefixes !== undefined) {
    if (!Array.isArray(raw.match.pathPrefixes)) {
      throw Error('RECIPE_INVALID: match.pathPrefixes must be an array.');
    }
    pathPrefixes = raw.match.pathPrefixes.map(validatePathPrefixString);
  }

  if (!raw.commands || typeof raw.commands !== 'object' || Array.isArray(raw.commands) || !Object.keys(raw.commands).length) {
    throw Error('RECIPE_INVALID: commands must be a non-empty object.');
  }

  for (const [cmdName, cmd] of Object.entries(raw.commands)) {
    if (!COMMAND_NAME_RE.test(cmdName)) {
      throw Error(`RECIPE_INVALID: invalid command name "${cmdName}".`);
    }
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) {
      throw Error(`RECIPE_INVALID: command "${cmdName}" must be an object.`);
    }
    if (typeof cmd.summary !== 'string' || !cmd.summary.trim() || cmd.summary.length > 240 || CONTROL_CHAR_RE.test(cmd.summary)) {
      throw Error(`RECIPE_INVALID: command "${cmdName}" requires a valid summary.`);
    }
    if (!cmd.risk || typeof cmd.risk !== 'object' || typeof cmd.risk.readOnly !== 'boolean') {
      throw Error(`RECIPE_INVALID: command "${cmdName}" requires risk.readOnly boolean.`);
    }
    if (!['read', 'write', 'high'].includes(cmd.risk.level)) {
      throw Error(`RECIPE_INVALID: command "${cmdName}" risk.level must be read|write|high.`);
    }
    if (cmd.risk.readOnly === true && cmd.risk.level !== 'read') {
      throw Error(`RECIPE_RISK_MISMATCH: readOnly command "${cmdName}" must have risk.level === "read".`);
    }
    if (cmd.parameters !== undefined) {
      if (!cmd.parameters || typeof cmd.parameters !== 'object' || Array.isArray(cmd.parameters)) {
        throw Error(`RECIPE_INVALID: command "${cmdName}" parameters must be an object.`);
      }
      for (const pKey of Object.keys(cmd.parameters)) {
        if (!PARAM_KEY_RE.test(pKey)) {
          throw Error(`RECIPE_INVALID: invalid parameter key "${pKey}" in command "${cmdName}".`);
        }
      }
    }
    if (!Array.isArray(cmd.steps) || cmd.steps.length === 0 || cmd.steps.length > MAX_RECIPE_STEPS) {
      throw Error(`RECIPE_INVALID: command "${cmdName}" must have 1..${MAX_RECIPE_STEPS} steps.`);
    }
    for (const [idx, step] of cmd.steps.entries()) {
      validateRecipeStep(step, cmd.risk, allowedOrigins, pathPrefixes, idx);
    }
    if (Array.isArray(cmd.successEvidence)) {
      for (const [evIdx, ev] of cmd.successEvidence.entries()) {
        if (ev?.urlPrefix !== undefined) {
          validateStepUrlScope(ev.urlPrefix, 'successEvidence.urlPrefix', allowedOrigins, pathPrefixes, evIdx);
        }
      }
    }
    if (cmd.sampleParams !== undefined) {
      if (!cmd.sampleParams || typeof cmd.sampleParams !== 'object' || Array.isArray(cmd.sampleParams)) {
        throw Error(`RECIPE_INVALID: command "${cmdName}" sampleParams must be an object.`);
      }
      for (const [spKey, spVal] of Object.entries(cmd.sampleParams)) {
        if (!PARAM_KEY_RE.test(spKey) || isSensitiveQueryKey(spKey)) {
          throw Error(`RECIPE_UNSAFE_CONTENT: invalid sampleParams key "${spKey}" in command "${cmdName}".`);
        }
        if (typeof spVal !== 'string' || spVal.length > 200 || CONTROL_CHAR_RE.test(spVal)) {
          throw Error(`RECIPE_INVALID: invalid sampleParams value for "${spKey}" in command "${cmdName}".`);
        }
      }
    }
    if (cmd.invalidationConditions !== undefined) {
      if (!Array.isArray(cmd.invalidationConditions) || cmd.invalidationConditions.length > 16) {
        throw Error(`RECIPE_INVALID: command "${cmdName}" invalidationConditions must be an array of at most 16 entries.`);
      }
      for (const cond of cmd.invalidationConditions) {
        if (!cond || typeof cond !== 'object' || Array.isArray(cond)) {
          throw Error(`RECIPE_INVALID: invalid invalidationConditions entry in command "${cmdName}".`);
        }
        for (const k of Object.keys(cond)) {
          if (FORBIDDEN_STEP_KEYS.has(k)) {
            throw Error(`RECIPE_UNSAFE_CONTENT: forbidden field "${k}" in invalidationConditions of "${cmdName}".`);
          }
        }
        if (!['selector_present', 'http_status', 'consecutive_failures'].includes(cond.type)) {
          throw Error(`RECIPE_INVALID: unsupported invalidationConditions type "${String(cond.type)}" in "${cmdName}".`);
        }
      }
    }
  }

  if (raw.preconditions !== undefined) {
    if (!raw.preconditions || typeof raw.preconditions !== 'object' || Array.isArray(raw.preconditions)) {
      throw Error('RECIPE_INVALID: preconditions must be an object.');
    }
    for (const listKey of ['loggedInSignals', 'loggedOutSignals']) {
      if (raw.preconditions[listKey] === undefined) continue;
      if (!Array.isArray(raw.preconditions[listKey]) || raw.preconditions[listKey].length > 16) {
        throw Error(`RECIPE_INVALID: preconditions.${listKey} must be an array of at most 16 items.`);
      }
      for (const sig of raw.preconditions[listKey]) {
        if (!sig || typeof sig !== 'object' || Array.isArray(sig)) {
          throw Error(`RECIPE_INVALID: invalid signal in preconditions.${listKey}.`);
        }
        for (const k of Object.keys(sig)) {
          if (FORBIDDEN_STEP_KEYS.has(k)) {
            throw Error(`RECIPE_UNSAFE_CONTENT: forbidden field "${k}" in preconditions.${listKey}.`);
          }
        }
        if (!['text', 'selector_present', 'url_prefix'].includes(sig.type)) {
          throw Error(`RECIPE_INVALID: unsupported precondition signal type "${String(sig.type)}".`);
        }
      }
    }
  }

  const digest = sha256Hex(stableJson(raw));
  return { manifest: raw, digest };
}

// ---------------------------------------------------------------------------
// Layer scanning & lazy cached index (overrides > installed > builtin)
// ---------------------------------------------------------------------------

async function computeLayerStamp(dirPath, layerName) {
  const dirInfo = await assertNotSymlinkIfExists(dirPath).catch(() => null);
  if (!dirInfo || !dirInfo.isDirectory()) return `${layerName}:missing`;
  const names = (await readdir(dirPath)).filter((n) => !n.startsWith('.')).sort();
  if (!names.length) return `${layerName}:empty`;
  const parts = [];
  for (const name of names) {
    const siteDir = path.join(dirPath, name);
    try {
      const sInfo = await lstat(siteDir);
      if (sInfo.isSymbolicLink()) {
        parts.push(`${name}:symlink`);
        continue;
      }
      if (!sInfo.isDirectory()) {
        parts.push(`${name}:file:${sInfo.size}:${Math.trunc(sInfo.mtimeMs)}`);
        continue;
      }
      const files = (await readdir(siteDir)).sort();
      const fileParts = [];
      for (const f of files) {
        const fi = await lstat(path.join(siteDir, f));
        fileParts.push(`${f}:${fi.isSymbolicLink() ? 'sym' : `${fi.size}:${Math.trunc(fi.mtimeMs)}`}`);
      }
      parts.push(`${name}[${fileParts.join(',')}]`);
    } catch {
      parts.push(`${name}:err`);
    }
  }
  return `${layerName}:${parts.join('|')}`;
}

async function computeRecipesStamp(roots) {
  const parts = await Promise.all([
    computeLayerStamp(roots.overridesDir, 'overrides'),
    computeLayerStamp(roots.installedDir, 'installed'),
    computeLayerStamp(roots.builtinDir, 'builtin')
  ]);
  parts.push(`embedded:${EMBEDDED_BUILTIN_RECIPES_STAMP}`);
  return sha256Hex(parts.join('\n')).slice(0, 32);
}

function summarizeRecipeManifestForIndex(manifest, digest, layerLabel) {
  return {
    site: manifest.site,
    version: manifest.version,
    title: manifest.title,
    description: manifest.description || '',
    domains: manifest.match.domains,
    origins: manifest.match.origins,
    source: layerLabel,
    digest,
    commands: Object.entries(manifest.commands).map(([name, cmd]) => ({
      name,
      summary: cmd.summary,
      aliases: Array.isArray(cmd.aliases) ? cmd.aliases : [],
      readOnly: cmd.risk.readOnly === true,
      riskLevel: cmd.risk.level,
      ...(cmd.sampleParams ? { sampleParams: cmd.sampleParams } : {})
    }))
  };
}

async function scanLayerSites(dirPath, layerLabel) {
  const found = new Map();
  const rejected = [];
  let dirInfo;
  try {
    dirInfo = await assertNotSymlinkIfExists(dirPath);
  } catch (error) {
    rejected.push({ site: '*', layer: layerLabel, error: String(error?.message ?? error) });
    return { found, rejected };
  }
  if (!dirInfo || !dirInfo.isDirectory()) return { found, rejected };
  const allowBuiltinWorkspaceLogs = layerLabel === 'builtin';
  const entries = (await readdir(dirPath)).sort();
  for (const siteName of entries) {
    if (siteName.startsWith('.')) continue;
    if (allowBuiltinWorkspaceLogs && BUILTIN_WORKSPACE_LOG_FILES.has(siteName.toLowerCase())) continue;
    const siteDir = path.join(dirPath, siteName);
    try {
      if (!SITE_ID_RE.test(siteName)) {
        throw Error('RECIPE_INVALID: invalid site directory name.');
      }
      const manifestPath = await scanRecipeDirSafe(siteDir, 0, { allowBuiltinWorkspaceLogs });
      const raw = await readRegularJsonFile(manifestPath);
      const { manifest, digest } = validateRecipeManifest(raw);
      if (manifest.site !== siteName) {
        throw Error(`RECIPE_INVALID: manifest.site "${manifest.site}" does not match directory "${siteName}".`);
      }
      found.set(siteName, {
        site: manifest.site,
        version: manifest.version,
        title: manifest.title,
        description: manifest.description || '',
        domains: manifest.match.domains,
        origins: manifest.match.origins,
        source: layerLabel,
        digest,
        commands: Object.entries(manifest.commands).map(([name, cmd]) => ({
          name,
          summary: cmd.summary,
          aliases: Array.isArray(cmd.aliases) ? cmd.aliases : [],
          readOnly: cmd.risk.readOnly === true,
          riskLevel: cmd.risk.level
        }))
      });
    } catch (error) {
      rejected.push({ site: siteName, layer: layerLabel, error: String(error?.message ?? error) });
    }
  }
  return { found, rejected };
}

export async function loadRecipeIndex(rootsInput, { forceRebuild = false } = {}) {
  const roots = resolveRecipeRoots(rootsInput);
  const stamp = await computeRecipesStamp(roots);

  if (!forceRebuild && roots.indexFile) {
    try {
      const cached = await readRegularJsonFile(roots.indexFile);
      if (cached && cached.version === 1 && cached.stamp === stamp && Array.isArray(cached.recipes)) {
        return { ...cached, fromCache: true };
      }
    } catch {
      // Cache missing or unreadable; rebuild below.
    }
  }

  const [overrideScan, installedScan, builtinScan] = await Promise.all([
    scanLayerSites(roots.overridesDir, 'override'),
    scanLayerSites(roots.installedDir, 'installed'),
    scanLayerSites(roots.builtinDir, 'builtin')
  ]);

  const rejected = [...overrideScan.rejected, ...installedScan.rejected, ...builtinScan.rejected];
  const merged = new Map();

  // Precedence: overrides > installed > builtin (disk) > embedded builtin
  for (const rawEmbedded of EMBEDDED_BUILTIN_RECIPES) {
    try {
      const { manifest, digest } = validateRecipeManifest(structuredClone(rawEmbedded));
      merged.set(manifest.site, { ...summarizeRecipeManifestForIndex(manifest, digest, 'builtin'), hasUpstream: false });
    } catch (error) {
      rejected.push({ site: String(rawEmbedded?.site ?? '*'), layer: 'builtin', error: String(error?.message ?? error) });
    }
  }
  for (const [site, entry] of builtinScan.found) {
    merged.set(site, { ...entry, hasUpstream: false });
  }
  for (const [site, entry] of installedScan.found) {
    merged.set(site, { ...entry, hasUpstream: builtinScan.found.has(site) || EMBEDDED_BUILTIN_BY_SITE.has(site) });
  }
  for (const [site, entry] of overrideScan.found) {
    const hasUpstream = installedScan.found.has(site) || builtinScan.found.has(site) || EMBEDDED_BUILTIN_BY_SITE.has(site);
    merged.set(site, { ...entry, hasUpstream });
  }

  const recipes = [...merged.values()].sort((a, b) => a.site.localeCompare(b.site));
  const indexData = {
    version: 1,
    stamp,
    updatedAt: new Date().toISOString(),
    recipes,
    rejected
  };

  if (roots.indexFile) {
    const withLock = await loadWithLock();
    await withLock(roots.indexFile, async () => {
      await writeJsonAtomic(roots.indexFile, indexData);
    }).catch(() => {});
  }

  return { ...indexData, fromCache: false };
}

// ---------------------------------------------------------------------------
// Detail lookup (lazy on-demand manifest load with full security scan)
// ---------------------------------------------------------------------------

async function loadFromLayer(dirPath, site, { allowBuiltinWorkspaceLogs = false } = {}) {
  const siteDir = path.join(dirPath, site);
  const dirInfo = await assertNotSymlinkIfExists(siteDir);
  if (!dirInfo) return null;
  if (!dirInfo.isDirectory()) {
    throw Error('RECIPE_UNSAFE_CONTENT: recipe site entry is not a directory.');
  }
  const manifestPath = await scanRecipeDirSafe(siteDir, 0, { allowBuiltinWorkspaceLogs });
  const raw = await readRegularJsonFile(manifestPath);
  const { manifest, digest } = validateRecipeManifest(raw);
  if (manifest.site !== site) {
    throw Error(`RECIPE_INVALID: manifest.site "${manifest.site}" does not match "${site}".`);
  }
  return { manifest, digest, file: manifestPath };
}

function loadEmbeddedBuiltin(site) {
  const raw = EMBEDDED_BUILTIN_BY_SITE.get(site);
  if (!raw) return null;
  const { manifest, digest } = validateRecipeManifest(structuredClone(raw));
  return { manifest, digest, file: null };
}

export async function getRecipeDetail(rootsInput, site, command) {
  if (typeof site !== 'string' || !SITE_ID_RE.test(site)) {
    throw Error('RECIPE_INVALID: invalid site identifier.');
  }
  if (command !== undefined && command !== null && command !== '' && !COMMAND_NAME_RE.test(String(command))) {
    throw Error('RECIPE_INVALID: invalid command identifier.');
  }
  const roots = resolveRecipeRoots(rootsInput);

  const layers = [
    { label: 'override', dir: roots.overridesDir },
    { label: 'installed', dir: roots.installedDir },
    { label: 'builtin', dir: roots.builtinDir }
  ];

  let chosen = null;
  let hasUpstream = false;
  for (const layer of layers) {
    const loaded = await loadFromLayer(layer.dir, site, { allowBuiltinWorkspaceLogs: layer.label === 'builtin' });
    if (!loaded) continue;
    if (!chosen) {
      chosen = { ...loaded, source: layer.label };
    } else {
      hasUpstream = true;
      break;
    }
  }
  const embedded = loadEmbeddedBuiltin(site);
  if (!chosen && embedded) {
    chosen = { ...embedded, source: 'builtin' };
  } else if (chosen && chosen.source !== 'builtin' && embedded) {
    hasUpstream = true;
  }
  if (!chosen) {
    throw Error(`RECIPE_NOT_FOUND: recipe "${site}" not found.`);
  }

  const base = {
    site: chosen.manifest.site,
    source: chosen.source,
    isOverridden: chosen.source === 'override',
    hasUpstream,
    digest: chosen.digest,
    manifest: chosen.manifest
  };

  if (command !== undefined && command !== null && command !== '') {
    const cmdName = String(command);
    const commandSpec = chosen.manifest.commands[cmdName];
    if (!commandSpec) {
      throw Error(`RECIPE_COMMAND_NOT_FOUND: command "${cmdName}" not found in recipe "${site}".`);
    }
    return { ...base, command: cmdName, commandSpec };
  }

  return base;
}

// ---------------------------------------------------------------------------
// Import preview (zero disk writes) & single-use commit
// ---------------------------------------------------------------------------

function sweepPreviewStore(store, nowTs) {
  for (const [token, rec] of store) {
    if (rec.expiresAt <= nowTs) store.delete(token);
  }
}

export async function previewRecipeImport(rawJsonOrOpts, options = {}) {
  const tokenStore = options.tokenStore ?? defaultPreviewTokens;
  const nowFn = options.now ?? Date.now;
  const roots = options.roots ? resolveRecipeRoots(options.roots) : null;

  let raw;
  if (typeof rawJsonOrOpts === 'string') {
    if (Buffer.byteLength(rawJsonOrOpts, 'utf8') > MAX_RECIPE_BYTES) {
      throw Error('RECIPE_INVALID: recipe JSON exceeds 256 KiB.');
    }
    try {
      raw = JSON.parse(rawJsonOrOpts);
    } catch {
      throw Error('RECIPE_INVALID: malformed recipe JSON.');
    }
  } else if (rawJsonOrOpts && typeof rawJsonOrOpts === 'object' && !Array.isArray(rawJsonOrOpts)) {
    if (typeof rawJsonOrOpts.dirPath === 'string' && rawJsonOrOpts.dirPath.trim()) {
      const manifestPath = await scanRecipeDirSafe(rawJsonOrOpts.dirPath.trim());
      raw = await readRegularJsonFile(manifestPath);
    } else if (rawJsonOrOpts.bundleJson !== undefined) {
      return previewRecipeImport(rawJsonOrOpts.bundleJson, options);
    } else if (rawJsonOrOpts.manifestJson !== undefined) {
      return previewRecipeImport(rawJsonOrOpts.manifestJson, options);
    } else {
      raw = rawJsonOrOpts;
    }
  } else {
    throw Error('RECIPE_INVALID: provide recipe JSON object, string, or { dirPath }.');
  }

  const { manifest, digest } = validateRecipeManifest(raw);
  const readOnlyCommands = [];
  const writeCommands = [];
  let stepCountTotal = 0;
  const parametersByCommand = {};

  for (const [cmdName, cmd] of Object.entries(manifest.commands)) {
    if (cmd.risk.readOnly) readOnlyCommands.push(cmdName);
    else writeCommands.push(cmdName);
    stepCountTotal += cmd.steps.length;
    parametersByCommand[cmdName] = cmd.parameters ?? {};
  }

  let conflict = false;
  if (roots) {
    const existing = await assertNotSymlinkIfExists(path.join(roots.installedDir, manifest.site, 'manifest.json')).catch(() => null);
    conflict = Boolean(existing);
  }

  const nowTs = nowFn();
  sweepPreviewStore(tokenStore, nowTs);
  if (tokenStore.size >= MAX_PREVIEW_TOKENS) {
    tokenStore.delete(tokenStore.keys().next().value);
  }
  const previewToken = `wcu-recipe-preview-${randomBytes(24).toString('hex')}`;
  const expiresAtMs = nowTs + PREVIEW_TTL_MS;
  tokenStore.set(previewToken, {
    manifest: structuredClone(manifest),
    digest,
    expiresAt: expiresAtMs
  });

  return {
    ok: true,
    previewToken,
    expiresAt: new Date(expiresAtMs).toISOString(),
    digest,
    manifestSummary: {
      site: manifest.site,
      version: manifest.version,
      title: manifest.title,
      description: manifest.description || ''
    },
    permissions: {
      origins: manifest.match.origins,
      domains: manifest.match.domains,
      readOnlyCommands,
      writeCommands,
      commandCount: Object.keys(manifest.commands).length,
      stepCountTotal,
      parametersByCommand,
      conflict
    }
  };
}

export async function commitRecipeImport(rootsOrOpts, previewTokenArg, optionsArg = {}) {
  let rootsInput;
  let previewToken;
  let options;
  if (previewTokenArg === undefined && rootsOrOpts && typeof rootsOrOpts === 'object' && typeof rootsOrOpts.previewToken === 'string') {
    rootsInput = rootsOrOpts.roots;
    previewToken = rootsOrOpts.previewToken;
    options = rootsOrOpts;
  } else {
    rootsInput = rootsOrOpts;
    previewToken = previewTokenArg;
    options = optionsArg ?? {};
  }

  if (typeof previewToken !== 'string' || !RECIPE_PREVIEW_TOKEN_RE.test(previewToken)) {
    throw Error('RECIPE_PREVIEW_INVALID: invalid previewToken.');
  }
  const tokenStore = options.tokenStore ?? defaultPreviewTokens;
  const nowFn = options.now ?? Date.now;
  sweepPreviewStore(tokenStore, nowFn());

  const record = tokenStore.get(previewToken);
  if (!record || record.expiresAt <= nowFn()) {
    if (record && record.expiresAt <= nowFn()) tokenStore.delete(previewToken);
    throw Error('RECIPE_PREVIEW_INVALID: previewToken is missing, expired, or already used.');
  }
  if (inFlightPreviewCommits.has(previewToken)) {
    throw Error('RECIPE_PREVIEW_INVALID: previewToken is already being committed.');
  }

  const roots = resolveRecipeRoots(rootsInput);
  const { manifest, digest } = validateRecipeManifest(record.manifest);
  await assertNotSymlinkIfExists(roots.installedDir);

  const siteDir = path.join(roots.installedDir, manifest.site);
  const destFile = path.join(siteDir, 'manifest.json');

  inFlightPreviewCommits.add(previewToken);
  try {
    const withLock = await loadWithLock();
    await withLock(destFile, async () => {
      const existingDir = await assertNotSymlinkIfExists(siteDir);
      if (existingDir) {
        const existingManifest = await assertNotSymlinkIfExists(destFile);
        if (existingManifest && options.replace !== true) {
          throw Error(`RECIPE_EXISTS: recipe "${manifest.site}" is already installed.`);
        }
      }
      await writeJsonAtomic(destFile, manifest);
    });
    // Consume single-use token only AFTER conflict validation and atomic write succeed,
    // so recoverable conflicts (RECIPE_EXISTS) allow in-place retry with replace: true.
    tokenStore.delete(previewToken);
  } finally {
    inFlightPreviewCommits.delete(previewToken);
  }

  await loadRecipeIndex(roots, { forceRebuild: true });

  return {
    ok: true,
    site: manifest.site,
    version: manifest.version,
    digest,
    source: 'installed',
    file: destFile
  };
}

// ---------------------------------------------------------------------------
// WALT/Skim Recipe Warm-Start Fallback (I4-R6 M5)
// ---------------------------------------------------------------------------

const WARM_START_BLANK_URL_RE = /^about:(?:blank|srcdoc)(?:[?#].*)?$/i;
const WARM_START_SENSITIVE_VAL_RE =
  /^(?:eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*|Bearer\s+\S+|(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,})$/i;

export function sanitizeRecipeCurrentUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return trimmed.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 240);
    }
    const origin =
      parsed.username || parsed.password
        ? `${parsed.protocol}//[redacted]@${parsed.host}`
        : parsed.origin;
    let safeSearch = '';
    if (parsed.search && parsed.search.length > 1) {
      const parts = parsed.search
        .slice(1)
        .split('&')
        .map((part) => {
          if (!part) return part;
          const eq = part.indexOf('=');
          if (eq < 0) return WARM_START_SENSITIVE_VAL_RE.test(part) ? '[redacted]' : part;
          const k = part.slice(0, eq);
          const v = part.slice(eq + 1);
          let dk = k;
          let dv = v;
          try { dk = decodeURIComponent(k.replace(/\+/g, ' ')); } catch {}
          try { dv = decodeURIComponent(v.replace(/\+/g, ' ')); } catch {}
          if (isSensitiveQueryKey(dk) || WARM_START_SENSITIVE_VAL_RE.test(dv)) {
            return `${k}=[redacted]`;
          }
          return part;
        });
      safeSearch = `?${parts.join('&')}`;
    }
    const safeHash =
      parsed.hash && /eyJ[A-Za-z0-9_-]{8,}|(?:token|secret|password|auth|code)=/i.test(parsed.hash)
        ? '#[redacted]'
        : parsed.hash;
    return `${origin}${parsed.pathname}${safeSearch}${safeHash}`.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 320);
  } catch {
    return trimmed
      .replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, 240);
  }
}

function cleanHintText(raw, maxLen) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw)
    .replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\r?\n(?:[ \t]*\r?\n)+/g, '\n')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1))}…` : cleaned;
}

export function summarizeCompactOutlineHint(
  rawOutline,
  {
    maxChars = RECIPE_WARM_START_MAX_OUTLINE_CHARS,
    tabKey = '',
    currentUrl = '',
    pageTitle = '',
    headings = null,
    landmarks = null,
    failedAtStep = null,
    attemptedSelectors = []
  } = {}
) {
  const limit = Math.max(80, Math.min(2000, Math.trunc(Number(maxChars) || RECIPE_WARM_START_MAX_OUTLINE_CHARS)));

  if (typeof rawOutline === 'string' && rawOutline.trim()) {
    return cleanHintText(rawOutline, limit);
  }
  if (Array.isArray(rawOutline) && rawOutline.length > 0) {
    const joined = rawOutline
      .map((line) => (typeof line === 'string' ? line.trim() : line?.text ?? line?.name ?? ''))
      .filter(Boolean)
      .slice(0, 20)
      .join('\n');
    if (joined) return cleanHintText(joined, limit);
  }
  if (rawOutline && typeof rawOutline === 'object' && !Array.isArray(rawOutline)) {
    const pieces = [];
    const titleVal = rawOutline.title ?? rawOutline.pageTitle ?? pageTitle;
    if (typeof titleVal === 'string' && titleVal.trim()) pieces.push(`Title: ${titleVal.trim()}`);
    if (typeof rawOutline.summary === 'string' && rawOutline.summary.trim()) pieces.push(rawOutline.summary.trim());
    if (typeof rawOutline.text === 'string' && rawOutline.text.trim()) pieces.push(rawOutline.text.trim());
    if (Array.isArray(rawOutline.lines) && rawOutline.lines.length) {
      pieces.push(rawOutline.lines.map((l) => String(l ?? '').trim()).filter(Boolean).slice(0, 15).join('\n'));
    }
    const hList = Array.isArray(rawOutline.headings) ? rawOutline.headings : Array.isArray(headings) ? headings : [];
    if (hList.length) {
      pieces.push(`Headings: ${hList.map((h) => String(h ?? '').trim()).filter(Boolean).slice(0, 8).join(' | ')}`);
    }
    const lList = Array.isArray(rawOutline.landmarks) ? rawOutline.landmarks : Array.isArray(landmarks) ? landmarks : [];
    if (lList.length) {
      pieces.push(`Landmarks: ${lList.map((l) => String(l ?? '').trim()).filter(Boolean).slice(0, 8).join(', ')}`);
    }
    if (pieces.length) return cleanHintText(pieces.join('\n'), limit);
  }

  const fallbackPieces = [];
  if (typeof pageTitle === 'string' && pageTitle.trim()) fallbackPieces.push(`Title: ${pageTitle.trim()}`);
  if (Array.isArray(headings) && headings.length) {
    fallbackPieces.push(`Headings: ${headings.map((h) => String(h ?? '').trim()).filter(Boolean).slice(0, 8).join(' | ')}`);
  }
  if (Array.isArray(landmarks) && landmarks.length) {
    fallbackPieces.push(`Landmarks: ${landmarks.map((l) => String(l ?? '').trim()).filter(Boolean).slice(0, 8).join(', ')}`);
  }
  if (fallbackPieces.length) return cleanHintText(fallbackPieces.join('\n'), limit);

  const safeUrl = sanitizeRecipeCurrentUrl(currentUrl);
  const selHint = Array.isArray(attemptedSelectors) && attemptedSelectors.length
    ? ` Missed selectors: ${attemptedSelectors.slice(0, 4).join(', ')}.`
    : '';
  const stepHint = failedAtStep !== null && failedAtStep !== undefined ? ` at step ${failedAtStep}` : '';
  return cleanHintText(
    `Warm tab "${tabKey || 'current'}" is loaded at ${safeUrl || 'target page'}; recipe extraction missed${stepHint}.${selHint} Inspect live outline via snapshot(browserTab="${tabKey || 'current'}") to locate updated DOM elements.`,
    limit
  );
}

function normalizeMatchedSteps(matchedSteps, failedAtStep) {
  if (Array.isArray(matchedSteps)) {
    return matchedSteps
      .filter((s) => s !== null && s !== undefined)
      .map((s, idx) => {
        if (typeof s === 'object' && !Array.isArray(s)) {
          return {
            step: Number.isInteger(s.step) ? s.step : idx + 1,
            type: typeof s.type === 'string' ? s.type : 'step',
            ok: s.ok !== false
          };
        }
        return { step: Number.isInteger(s) ? s : idx + 1, type: 'step', ok: true };
      });
  }
  if (Number.isInteger(matchedSteps) && matchedSteps > 0) {
    return Array.from({ length: matchedSteps }, (_, idx) => ({ step: idx + 1, type: 'step', ok: true }));
  }
  if (Number.isInteger(failedAtStep) && failedAtStep > 1) {
    return Array.from({ length: failedAtStep - 1 }, (_, idx) => ({ step: idx + 1, type: 'step', ok: true }));
  }
  return [];
}

export function buildRecipeWarmStartFallback(context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  const cleanTabKey = typeof ctx.tabKey === 'string' ? ctx.tabKey.trim() : '';
  const safeUrl = sanitizeRecipeCurrentUrl(ctx.currentUrl ?? ctx.url ?? '');
  const isLoadedTab =
    Boolean(cleanTabKey) &&
    Boolean(safeUrl) &&
    !WARM_START_BLANK_URL_RE.test(safeUrl) &&
    ctx.pageLoaded !== false &&
    ctx.tabClosed !== true &&
    !ctx.scopeError;

  const failedAtStep =
    Number.isInteger(ctx.failedAtStep) && ctx.failedAtStep >= 1
      ? ctx.failedAtStep
      : Number.isInteger(ctx.step) && ctx.step >= 1
        ? ctx.step
        : null;
  const matchedSteps = normalizeMatchedSteps(ctx.matchedSteps, failedAtStep);
  const extractedCount = Number.isInteger(ctx.extractedCount) && ctx.extractedCount >= 0 ? ctx.extractedCount : 0;
  const missingFields = Array.isArray(ctx.missingFields)
    ? [...new Set(ctx.missingFields.map((f) => String(f ?? '').trim()).filter(Boolean))]
    : [];
  const reason =
    typeof ctx.reason === 'string' && ctx.reason.trim()
      ? ctx.reason.trim()
      : missingFields.length > 0
        ? 'RECIPE_REQUIRED_FIELD_MISSING'
        : 'RECIPE_EXTRACT_EMPTY';
  const attemptedSelectors = Array.isArray(ctx.attemptedSelectors)
    ? [...new Set(ctx.attemptedSelectors.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, 8)
    : [];
  const site = typeof ctx.site === 'string' && ctx.site.trim() ? ctx.site.trim() : null;
  const command = typeof ctx.command === 'string' && ctx.command.trim() ? ctx.command.trim() : null;

  if (!isLoadedTab) {
    return {
      ok: false,
      warmStartFallback: false,
      reason,
      ...(site ? { site } : {}),
      ...(command ? { command } : {}),
      tabKey: cleanTabKey || null,
      currentUrl: safeUrl || null,
      matchedSteps,
      matchedStepCount: matchedSteps.length,
      failedAtStep,
      extractedCount,
      missingFields,
      ...(attemptedSelectors.length ? { attemptedSelectors } : {}),
      compactOutlineHint: null,
      advice: 'Target tab is not open or loaded; reopen or navigate before retrying extraction.'
    };
  }

  const compactOutlineHint = summarizeCompactOutlineHint(
    ctx.compactOutlineHint ?? ctx.liveOutline ?? ctx.outline ?? null,
    {
      maxChars: ctx.maxOutlineChars,
      tabKey: cleanTabKey,
      currentUrl: safeUrl,
      pageTitle: ctx.pageTitle ?? ctx.title ?? '',
      headings: ctx.headings ?? null,
      landmarks: ctx.landmarks ?? null,
      failedAtStep,
      attemptedSelectors
    }
  );

  const missDetail =
    missingFields.length > 0
      ? `required field(s) [${missingFields.join(', ')}] missing`
      : `extractedCount=${extractedCount} (DOM selectors missed)`;
  const advice =
    typeof ctx.advice === 'string' && ctx.advice.trim()
      ? cleanHintText(ctx.advice, 320)
      : cleanHintText(
          `Recipe extraction missed${failedAtStep ? ` at step ${failedAtStep}` : ''} (${missDetail}) after ${matchedSteps.length} matched step(s). Keep warm tab "${cleanTabKey}" open at ${safeUrl}—do NOT reopen or re-navigate from scratch; continue directly on this loaded tab using the live outline / snapshot or find.`,
          320
        );

  return {
    ok: false,
    warmStartFallback: true,
    reason,
    ...(site ? { site } : {}),
    ...(command ? { command } : {}),
    tabKey: cleanTabKey,
    currentUrl: safeUrl,
    matchedSteps,
    matchedStepCount: matchedSteps.length,
    failedAtStep,
    extractedCount,
    missingFields,
    ...(attemptedSelectors.length ? { attemptedSelectors } : {}),
    compactOutlineHint,
    advice,
    preserveTab: true,
    skipReopen: true,
    recommendedNextAction: {
      tool: 'snapshot',
      browserTab: cleanTabKey,
      reason: 'continue_on_loaded_tab'
    }
  };
}

export function evaluateRecipeExtraction(stepSpec = {}, extractionResult = null, context = {}) {
  const step = stepSpec && typeof stepSpec === 'object' ? stepSpec : {};
  const mode = step.mode === 'single' ? 'single' : 'list';
  const fields = step.fields && typeof step.fields === 'object' && !Array.isArray(step.fields) ? step.fields : {};
  const requiredFieldNames = Object.entries(fields)
    .filter(([, spec]) => spec && typeof spec === 'object' && spec.required === true)
    .map(([name]) => name);

  const res = extractionResult && typeof extractionResult === 'object' ? extractionResult : {};
  const rawData =
    res.data !== undefined
      ? res.data
      : res.items !== undefined
        ? res.items
        : res.rows !== undefined
          ? res.rows
          : res.row !== undefined
            ? res.row
            : null;

  const isPresentValue = (v) => v !== null && v !== undefined && String(v).trim() !== '';
  const hasNonEmptyField = (row) =>
    Boolean(row && typeof row === 'object' && !Array.isArray(row) && Object.values(row).some(isPresentValue));
  const findMissingRequired = (row) => {
    if (!requiredFieldNames.length) return [];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return [...requiredFieldNames];
    return requiredFieldNames.filter((k) => !isPresentValue(row[k]));
  };

  let extractedCount = 0;
  let missingFields = [];
  let ok = false;

  if (Array.isArray(res.missingFields) && res.missingFields.length > 0) {
    missingFields = [...new Set(res.missingFields.map((f) => String(f ?? '').trim()).filter(Boolean))];
  }

  if (mode === 'single') {
    const row = Array.isArray(rawData) ? (rawData[0] ?? null) : rawData;
    const explicitCount = Number.isInteger(res.extractedCount) ? res.extractedCount : null;
    const containerCount = Number.isInteger(res.containerCount) ? res.containerCount : null;
    const hasContent = hasNonEmptyField(row);
    const missing = missingFields.length ? missingFields : hasContent || (containerCount !== null && containerCount >= 1) ? findMissingRequired(row) : [];
    missingFields = missing;

    if (explicitCount !== null) {
      extractedCount = Math.max(0, explicitCount);
    } else if (containerCount !== null && containerCount === 0) {
      extractedCount = 0;
    } else {
      extractedCount = hasContent ? 1 : 0;
    }
    ok = extractedCount >= 1 && missingFields.length === 0 && (row === null ? explicitCount >= 1 : hasContent);
  } else {
    const rows = Array.isArray(rawData) ? rawData : rawData && typeof rawData === 'object' ? [rawData] : [];
    const explicitCount = Number.isInteger(res.extractedCount) ? res.extractedCount : null;
    const nonEmptyRows = rows.filter(hasNonEmptyField);
    const validRows = nonEmptyRows.filter((row) => findMissingRequired(row).length === 0);

    if (explicitCount !== null && rows.length === 0) {
      extractedCount = Math.max(0, explicitCount);
      ok = (extractedCount >= 1 || step.allowEmpty === true) && missingFields.length === 0;
    } else if (rows.length === 0) {
      extractedCount = 0;
      ok = step.allowEmpty === true && missingFields.length === 0;
    } else {
      extractedCount = validRows.length;
      if (nonEmptyRows.length > 0 && validRows.length === 0 && missingFields.length === 0) {
        // Every extracted item missed at least one required field -> surface missing required field names.
        const missingSet = new Set();
        for (const row of nonEmptyRows) {
          for (const k of findMissingRequired(row)) missingSet.add(k);
        }
        missingFields = [...missingSet];
      }
      ok = validRows.length >= 1 && missingFields.length === 0;
    }
  }

  if (ok) {
    return {
      ok: true,
      warmStartFallback: false,
      extractedCount,
      missingFields: [],
      data: rawData
    };
  }

  const selectorInfo = collectRecipeStepSelectors(step);
  const mergedSelectors = [
    ...(Array.isArray(context?.attemptedSelectors) ? context.attemptedSelectors : []),
    ...selectorInfo.cssSelectors
  ];

  return buildRecipeWarmStartFallback({
    ...context,
    extractedCount,
    missingFields,
    attemptedSelectors: mergedSelectors,
    reason:
      context?.reason ||
      (missingFields.length > 0 ? 'RECIPE_REQUIRED_FIELD_MISSING' : 'RECIPE_EXTRACT_EMPTY')
  });
}

// ---------------------------------------------------------------------------
// Zero-side-effect dryRunRecipe
// ---------------------------------------------------------------------------

export function getRequiredToolsForRecipeCommand(commandSpec) {
  const required = new Set();
  for (const step of commandSpec?.steps ?? []) {
    if (step?.type === 'navigate') required.add('set_value');
    else if (step?.type === 'wait_for') required.add('wait_for');
    else if (step?.type === 'extract') required.add('find');
    else if (step?.type === 'click') required.add('click');
    else if (step?.type === 'set_value') required.add('set_value');
    else if (step?.type === 'keypress') required.add('keypress');
  }
  return [...required];
}

export async function dryRunRecipe(recipeInput, params = {}, options = {}) {
  let manifest;
  let commandName = options.command;
  let commandSpec;

  if (recipeInput?.manifest && recipeInput?.commandSpec) {
    manifest = recipeInput.manifest;
    commandName = commandName ?? recipeInput.command;
    commandSpec = recipeInput.commandSpec;
  } else if (recipeInput?.schemaVersion === RECIPE_SCHEMA_VERSION) {
    const validated = validateRecipeManifest(recipeInput);
    manifest = validated.manifest;
    const cmdNames = Object.keys(manifest.commands);
    commandName = commandName ?? (cmdNames.length === 1 ? cmdNames[0] : '');
    if (!commandName || !manifest.commands[commandName]) {
      throw Error(`RECIPE_COMMAND_NOT_FOUND: specify a valid command (${cmdNames.join(', ')}).`);
    }
    commandSpec = manifest.commands[commandName];
  } else {
    throw Error('RECIPE_INVALID: provide a validated recipe manifest for dryRunRecipe.');
  }

  if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
    throw Error('RECIPE_INVALID: params must be an object.');
  }

  // Validate and resolve parameters (applying defaults without leaking sensitive values)
  const resolvedValues = {};
  const paramSpecs = commandSpec.parameters ?? {};
  for (const [key, spec] of Object.entries(paramSpecs)) {
    const rawVal = params?.[key];
    let val;
    if (rawVal === undefined) {
      if (spec.default !== undefined) val = String(spec.default);
      else if (spec.required === true) throw Error(`RECIPE_INVALID: missing required parameter "${key}".`);
      else continue;
    } else {
      if (typeof rawVal !== 'string') throw Error(`RECIPE_INVALID: parameter "${key}" must be a string.`);
      val = rawVal;
    }
    if (CONTROL_CHAR_RE.test(val)) throw Error(`RECIPE_INVALID: control characters forbidden in parameter "${key}".`);
    const maxLen = spec.maxLength ?? spec.maxLen ?? 200;
    if (val.length > maxLen) throw Error(`RECIPE_INVALID: parameter "${key}" exceeds max length (${maxLen}).`);
    if (Number.isInteger(spec.minLength) && val.length < spec.minLength) {
      throw Error(`RECIPE_INVALID: parameter "${key}" is shorter than minLength (${spec.minLength}).`);
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
      throw Error(`RECIPE_INVALID: parameter "${key}" must be one of ${spec.enum.join(', ')}.`);
    }
    resolvedValues[key] = val;
  }

  const allowedOrigins = new Set(manifest.match.origins);
  const pathPrefixes = Array.isArray(manifest.match.pathPrefixes) ? manifest.match.pathPrefixes : [];
  const previewUrls = [];
  const stepReports = [];
  let requiresApproval = commandSpec.risk.readOnly !== true;

  for (const [idx, step] of commandSpec.steps.entries()) {
    const safety = classifyStepSafety(step);
    if (safety !== 'readonly_nav') requiresApproval = true;

    if (step.type === 'navigate') {
      const previewUrl = assembleSafeQueryUrl(step, resolvedValues, { checkPolicy: options.checkPolicy !== false, env: options.env });
      const scope = checkRecipeUrlScope(previewUrl, allowedOrigins, pathPrefixes);
      if (!scope.ok) {
        if (scope.reason === 'path_mismatch') {
          throw Error(`RECIPE_PATH_MISMATCH: assembled URL path "${scope.actualPath}" is outside match.pathPrefixes.`);
        }
        throw Error(`RECIPE_ORIGIN_MISMATCH: assembled URL origin "${scope.actualOrigin}" not in match.origins.`);
      }
      const origin = scope.actualOrigin;
      previewUrls.push(previewUrl);
      stepReports.push({ step: idx + 1, type: 'navigate', previewUrl, origin, safety, ok: true });
    } else if (step.type === 'wait_for') {
      if (step.urlPrefix) {
        const scope = checkRecipeUrlScope(step.urlPrefix, allowedOrigins, pathPrefixes);
        if (!scope.ok) {
          if (scope.reason === 'path_mismatch') {
            throw Error(`RECIPE_PATH_MISMATCH: wait_for urlPrefix path "${scope.actualPath}" is outside match.pathPrefixes.`);
          }
          throw Error(`RECIPE_ORIGIN_MISMATCH: wait_for urlPrefix origin "${scope.actualOrigin}" not in match.origins.`);
        }
      }
      const selectorCandidates = collectRecipeStepSelectors(step);
      stepReports.push({
        step: idx + 1,
        type: 'wait_for',
        ...(step.selector ? { selector: step.selector } : {}),
        ...(selectorCandidates.entries.length ? { selectorCandidates: selectorCandidates.cssSelectors, fallbackCount: Math.max(0, selectorCandidates.entries.length - 1) } : {}),
        ...(step.urlPrefix ? { urlPrefix: step.urlPrefix } : {}),
        timeoutMs: step.timeoutMs ?? 5000,
        safety,
        ok: true
      });
    } else if (step.type === 'extract') {
      const selectorCandidates = collectRecipeStepSelectors(step);
      stepReports.push({
        step: idx + 1,
        type: 'extract',
        mode: step.mode,
        containerSelector: step.containerSelector ?? step.selector,
        ...(selectorCandidates.entries.length ? { selectorCandidates: selectorCandidates.cssSelectors, fallbackCount: Math.max(0, selectorCandidates.entries.length - 1) } : {}),
        fieldNames: Object.keys(step.fields),
        safety,
        ok: true
      });
    } else {
      stepReports.push({
        step: idx + 1,
        type: step.type,
        safety,
        requiresApproval: true,
        ok: true
      });
    }
  }

  // Optional read-only precondition & invalidation probe (zero side effects)
  let preconditionResult = {
    checked: false,
    blockedReason: null,
    loginRequired: manifest.preconditions?.loginRequired === true,
    loggedOutSignalCount: Array.isArray(manifest.preconditions?.loggedOutSignals) ? manifest.preconditions.loggedOutSignals.length : 0
  };
  let invalidationResult = {
    checked: false,
    invalidated: false,
    reason: null,
    needsRecheck: false,
    ruleCount: Array.isArray(commandSpec.invalidationConditions) ? commandSpec.invalidationConditions.length : 0
  };
  let warmStartFallbackPayload = null;
  if (typeof options.probeFn === 'function') {
    const probe = await options.probeFn({
      site: manifest.site,
      command: commandName,
      preconditions: manifest.preconditions ?? {},
      invalidationConditions: commandSpec.invalidationConditions ?? [],
      previewUrls,
      steps: stepReports
    });
    const evalPre = probe?.blockedReason
      ? { ok: false, blockedReason: probe.blockedReason, recoveryHint: probe.recoveryHint ?? null }
      : evaluateRecipePreconditions(manifest, probe ?? {});
    preconditionResult = {
      ...preconditionResult,
      checked: true,
      blockedReason: evalPre.blockedReason ?? null,
      matchedSelectors: probe?.matchedSelectors ?? null,
      ...(evalPre.recoveryHint ? { recoveryHint: evalPre.recoveryHint } : {})
    };
    const evalInv = evaluateRecipeInvalidation(commandSpec, probe ?? {});
    invalidationResult = {
      ...invalidationResult,
      checked: true,
      invalidated: evalInv.invalidated,
      reason: evalInv.reason,
      needsRecheck: evalInv.needsRecheck,
      ...(evalInv.recoveryHint ? { recoveryHint: evalInv.recoveryHint } : {})
    };

    const hasLiveExtractionProbe =
      !preconditionResult.blockedReason &&
      !invalidationResult.invalidated &&
      probe &&
      typeof probe === 'object' &&
      (
        probe.extraction !== undefined ||
        probe.extractResult !== undefined ||
        probe.extractedCount !== undefined ||
        probe.extracted !== undefined ||
        probe.extractStepMissed === true
      );

    if (hasLiveExtractionProbe) {
      const requestedStepNum = Number.isInteger(probe.failedAtStep) ? probe.failedAtStep : null;
      let extractIdx = requestedStepNum !== null ? requestedStepNum - 1 : -1;
      if (extractIdx < 0 || extractIdx >= commandSpec.steps.length) {
        extractIdx = commandSpec.steps.findIndex((s) => s?.type === 'extract');
      }
      const extractStep = extractIdx >= 0 ? commandSpec.steps[extractIdx] : { type: 'extract', mode: 'list', fields: {} };
      const failedAtStep = extractIdx >= 0 ? extractIdx + 1 : commandSpec.steps.length;
      const defaultMatchedSteps = stepReports
        .slice(0, Math.max(0, failedAtStep - 1))
        .map((s) => ({ step: s.step, type: s.type, ok: s.ok !== false }));
      const rawExtraction =
        probe.extraction && typeof probe.extraction === 'object'
          ? probe.extraction
          : probe.extractResult && typeof probe.extractResult === 'object'
            ? probe.extractResult
            : {
                extractedCount: probe.extractStepMissed === true ? 0 : probe.extractedCount,
                data: probe.extracted,
                missingFields: probe.missingFields
              };
      const evaluated = evaluateRecipeExtraction(extractStep, rawExtraction, {
        site: manifest.site,
        command: commandName,
        tabKey: probe.tabKey ?? options.tabKey ?? '',
        currentUrl: probe.currentUrl ?? probe.url ?? options.currentUrl ?? '',
        pageLoaded: probe.pageLoaded,
        tabClosed: probe.tabClosed,
        scopeError: probe.scopeError,
        matchedSteps: probe.matchedSteps ?? defaultMatchedSteps,
        failedAtStep,
        compactOutlineHint: probe.compactOutlineHint,
        liveOutline: probe.liveOutline,
        outline: probe.outline,
        pageTitle: probe.pageTitle ?? probe.title,
        headings: probe.headings,
        landmarks: probe.landmarks,
        advice: probe.advice
      });
      if (!evaluated.ok) {
        warmStartFallbackPayload = evaluated;
        if (extractIdx >= 0 && stepReports[extractIdx]) {
          stepReports[extractIdx] = {
            ...stepReports[extractIdx],
            ok: false,
            extractedCount: evaluated.extractedCount,
            ...(evaluated.missingFields.length ? { missingFields: evaluated.missingFields } : {}),
            ...(evaluated.warmStartFallback ? { warmStartFallback: true } : {})
          };
        }
      }
    }
  }

  return {
    ok: !preconditionResult.blockedReason && !invalidationResult.invalidated && !warmStartFallbackPayload,
    dryRun: true,
    site: manifest.site,
    command: commandName,
    readOnly: commandSpec.risk.readOnly === true,
    requiresApproval,
    boundParamKeys: Object.keys(resolvedValues).sort(),
    requiredTools: getRequiredToolsForRecipeCommand(commandSpec),
    previewUrls,
    steps: stepReports,
    preconditions: preconditionResult,
    invalidation: invalidationResult,
    ...(warmStartFallbackPayload
      ? {
          warmStartFallback: warmStartFallbackPayload.warmStartFallback,
          reason: warmStartFallbackPayload.reason,
          tabKey: warmStartFallbackPayload.tabKey,
          currentUrl: warmStartFallbackPayload.currentUrl,
          matchedSteps: warmStartFallbackPayload.matchedSteps,
          matchedStepCount: warmStartFallbackPayload.matchedStepCount,
          failedAtStep: warmStartFallbackPayload.failedAtStep,
          extractedCount: warmStartFallbackPayload.extractedCount,
          missingFields: warmStartFallbackPayload.missingFields,
          compactOutlineHint: warmStartFallbackPayload.compactOutlineHint,
          advice: warmStartFallbackPayload.advice,
          ...(warmStartFallbackPayload.warmStartFallback
            ? {
                preserveTab: true,
                skipReopen: true,
                recommendedNextAction: warmStartFallbackPayload.recommendedNextAction
              }
            : {})
        }
      : {})
  };
}

// ---------------------------------------------------------------------------
// eject / reset / remove (overrides layer with recoverable reset-backup)
// ---------------------------------------------------------------------------

export async function ejectRecipe(rootsInput, site, { force = false } = {}) {
  if (typeof site !== 'string' || !SITE_ID_RE.test(site)) {
    throw Error('RECIPE_INVALID: invalid site identifier.');
  }
  const roots = resolveRecipeRoots(rootsInput);
  await assertNotSymlinkIfExists(roots.overridesDir);

  const overrideSiteDir = path.join(roots.overridesDir, site);
  const overrideFile = path.join(overrideSiteDir, 'manifest.json');

  const withLock = await loadWithLock();
  const result = await withLock(overrideFile, async () => {
    const existingOverride = await assertNotSymlinkIfExists(overrideFile);
    if (existingOverride && !force) {
      throw Error(`RECIPE_ALREADY_EJECTED: override for "${site}" already exists.`);
    }
    const upstreamInstalled = await loadFromLayer(roots.installedDir, site);
    const upstreamBuiltinDisk = upstreamInstalled ? null : await loadFromLayer(roots.builtinDir, site, { allowBuiltinWorkspaceLogs: true });
    const upstreamBuiltinEmbedded = !upstreamInstalled && !upstreamBuiltinDisk ? loadEmbeddedBuiltin(site) : null;
    const upstreamBuiltin = upstreamBuiltinDisk ?? upstreamBuiltinEmbedded;
    const upstream = upstreamInstalled
      ? { ...upstreamInstalled, source: 'installed' }
      : upstreamBuiltin
        ? { ...upstreamBuiltin, source: 'builtin' }
        : null;
    if (!upstream) {
      throw Error(`RECIPE_NOT_FOUND: no upstream recipe found for "${site}".`);
    }
    await writeJsonAtomic(overrideFile, upstream.manifest);
    return {
      ejectedFromSource: upstream.source,
      ejectedFromDigest: upstream.digest
    };
  });

  await loadRecipeIndex(roots, { forceRebuild: true });

  return {
    ok: true,
    site,
    source: 'override',
    file: overrideFile,
    ...result
  };
}

export async function resetRecipe(rootsInput, site, { now = Date.now } = {}) {
  if (typeof site !== 'string' || !SITE_ID_RE.test(site)) {
    throw Error('RECIPE_INVALID: invalid site identifier.');
  }
  const roots = resolveRecipeRoots(rootsInput);
  await assertNotSymlinkIfExists(roots.overridesDir);

  const overrideSiteDir = path.join(roots.overridesDir, site);
  const overrideFile = path.join(overrideSiteDir, 'manifest.json');
  const backupRoot = path.join(roots.overridesDir, '.reset-backup');
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupRoot, `${site}-${stamp}-${randomBytes(3).toString('hex')}`);

  const withLock = await loadWithLock();
  await withLock(overrideFile, async () => {
    const info = await assertNotSymlinkIfExists(overrideSiteDir);
    if (!info || !info.isDirectory()) {
      throw Error(`RECIPE_OVERRIDE_NOT_FOUND: no local override found for "${site}".`);
    }
    await mkdir(backupRoot, { recursive: true });
    await rename(overrideSiteDir, backupDir);
  });

  await loadRecipeIndex(roots, { forceRebuild: true });

  const hasInstalled = Boolean(await assertNotSymlinkIfExists(path.join(roots.installedDir, site, 'manifest.json')).catch(() => null));
  const hasBuiltin =
    Boolean(await assertNotSymlinkIfExists(path.join(roots.builtinDir, site, 'manifest.json')).catch(() => null)) ||
    EMBEDDED_BUILTIN_BY_SITE.has(site);
  const restoredSource = hasInstalled ? 'installed' : hasBuiltin ? 'builtin' : null;

  return {
    ok: true,
    site,
    reset: true,
    backupDir,
    restoredSource
  };
}

export async function removeRecipe(rootsInput, site) {
  if (typeof site !== 'string' || !SITE_ID_RE.test(site)) {
    throw Error('RECIPE_INVALID: invalid site identifier.');
  }
  const roots = resolveRecipeRoots(rootsInput);
  await assertNotSymlinkIfExists(roots.installedDir);

  const siteDir = path.join(roots.installedDir, site);
  const manifestFile = path.join(siteDir, 'manifest.json');

  const withLock = await loadWithLock();
  const removed = await withLock(manifestFile, async () => {
    const info = await assertNotSymlinkIfExists(siteDir);
    if (!info) return false;
    if (!info.isDirectory()) throw Error('RECIPE_UNSAFE_CONTENT: installed site entry is not a directory.');
    await rm(siteDir, { recursive: true, force: true });
    return true;
  });

  if (removed) await loadRecipeIndex(roots, { forceRebuild: true });
  return { ok: true, site, removed };
}

// ---------------------------------------------------------------------------
// Loopback HTTP handler (/dsh-computer-use-win/api/recipes)
// ---------------------------------------------------------------------------

async function isTrustedLoopbackRequest(request, { trustedRequest, trustTransport = false } = {}) {
  if (typeof trustedRequest !== 'function') {
    const isTrustedLocalExperienceRequest = await loadIsTrustedLocalExperienceRequest();
    return isTrustedLocalExperienceRequest(request, { trustTransport });
  }
  if (!trustedRequest(request)) return false;
  const headers = request?.headers ?? {};
  const host = String(headers.host ?? '').trim();
  if (!host || !LOOPBACK_HOST_RE.test(host)) return false;
  if (headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined) return false;
  const remote = request?.socket?.remoteAddress ?? request?.connection?.remoteAddress;
  if (remote === undefined) return Boolean(trustTransport);
  return LOOPBACK_ADDRS.has(String(remote));
}

async function readRecipeBody(request) {
  const parsed = await readJsonBody(request, { limit: MAX_RECIPE_BYTES, checkContentLength: true });
  if (!parsed.ok) {
    throw Error(parsed.status === 413
      ? 'PAYLOAD_TOO_LARGE: recipe payload exceeds 256 KiB.'
      : 'INVALID_BODY: malformed JSON request body.');
  }
  if (parsed.body.op !== 'preview-import' && parsed.bytes > MAX_REGULAR_BODY_BYTES) {
    throw Error('PAYLOAD_TOO_LARGE: request exceeds 64 KiB limit.');
  }
  return parsed.body;
}

export function createRecipeHttpHandler({
  roots: rootsInput,
  env = process.env,
  trustedRequest,
  trustTransport = false,
  onIndexChanged = null,
  now = Date.now
} = {}) {
  const roots = resolveRecipeRoots(rootsInput ? { ...rootsInput, env } : { env });
  const handlerTokenStore = new Map();

  const notifyIndexChanged = async () => {
    if (typeof onIndexChanged === 'function') {
      await onIndexChanged(env);
    } else {
      const syncLearnedIndex = await loadSyncLearnedIndex();
      await syncLearnedIndex(env).catch(() => {});
    }
  };

  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      });
      response.end(JSON.stringify(body));
    };

    if (!(await isTrustedLoopbackRequest(request, { trustedRequest, trustTransport }))) {
      return send(403, { ok: false, error: 'FORBIDDEN' });
    }

    try {
      if (request.method === 'GET') {
        const parsedUrl = new URL(request.url || RECIPES_ROUTE, 'http://127.0.0.1');
        const op = parsedUrl.searchParams.get('op') || 'list';

        if (op === 'list') {
          const index = await loadRecipeIndex(roots);
          return send(200, { ok: true, ...index });
        }
        if (op === 'detail') {
          const site = parsedUrl.searchParams.get('site') ?? '';
          const command = parsedUrl.searchParams.get('command') || undefined;
          const detail = await getRecipeDetail(roots, site, command);
          return send(200, { ok: true, ...detail });
        }
        return send(400, { ok: false, error: 'UNSUPPORTED_OP' });
      }

      if (request.method !== 'POST') {
        return send(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
      }

      const body = await readRecipeBody(request);

      if (body.op === 'preview-import') {
        if (!exactKeys(body, ['op', 'rawJson', 'bundleJson', 'manifestJson', 'dirPath'])) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const source =
          body.dirPath !== undefined
            ? { dirPath: body.dirPath }
            : body.rawJson !== undefined
              ? body.rawJson
              : body.bundleJson !== undefined
                ? body.bundleJson
                : body.manifestJson;
        const preview = await previewRecipeImport(source, { roots, tokenStore: handlerTokenStore, now });
        return send(200, preview);
      }

      if (body.op === 'commit-import') {
        if (!exactKeys(body, ['op', 'previewToken', 'replace'])) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const committed = await commitRecipeImport(roots, body.previewToken, {
          replace: body.replace === true,
          tokenStore: handlerTokenStore,
          now
        });
        await notifyIndexChanged();
        return send(200, committed);
      }

      if (body.op === 'dry-run') {
        if (!exactKeys(body, ['op', 'site', 'command', 'params', 'values'])) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const detail = await getRecipeDetail(roots, body.site, body.command);
        const result = await dryRunRecipe(detail, body.params ?? body.values ?? {}, { env });
        return send(200, result);
      }

      if (body.op === 'eject') {
        if (!exactKeys(body, ['op', 'site', 'force'])) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const result = await ejectRecipe(roots, body.site, { force: body.force === true });
        await notifyIndexChanged();
        return send(200, result);
      }

      if (body.op === 'reset') {
        if (!exactKeys(body, ['op', 'site'])) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const result = await resetRecipe(roots, body.site, { now });
        await notifyIndexChanged();
        return send(200, result);
      }

      if (body.op === 'remove') {
        if (!exactKeys(body, ['op', 'site'])) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const result = await removeRecipe(roots, body.site);
        await notifyIndexChanged();
        return send(200, result);
      }

      return send(400, { ok: false, error: 'UNSUPPORTED_OP' });
    } catch (error) {
      const raw = String(error?.message ?? error);
      const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] || 'INTERNAL_ERROR';
      const detailBody = raw.replace(/^[A-Z][A-Z0-9_]+:\s*/, '').trim().slice(0, 240);
      const hasLocalPath = /(?:^|[\s"'(=])(?:[A-Za-z]:\\|\\\\|file:\/\/\/|\/(?:Users|home|var|etc|tmp)\/)/i.test(detailBody);
      const detail = detailBody && !hasLocalPath ? detailBody : undefined;
      if (code === 'PAYLOAD_TOO_LARGE') return send(413, { ok: false, error: code, ...(detail ? { detail } : {}) });
      if (code === 'RECIPE_EXISTS' || code === 'RECIPE_ALREADY_EJECTED') return send(409, { ok: false, error: code, ...(detail ? { detail } : {}) });
      if (code === 'RECIPE_NOT_FOUND' || code === 'RECIPE_COMMAND_NOT_FOUND' || code === 'RECIPE_OVERRIDE_NOT_FOUND') {
        return send(404, { ok: false, error: code, ...(detail ? { detail } : {}) });
      }
      if (
        code === 'INVALID_BODY' ||
        code === 'RECIPE_INVALID' ||
        code === 'RECIPE_UNSAFE_CONTENT' ||
        code === 'RECIPE_RISK_MISMATCH' ||
        code === 'RECIPE_ORIGIN_MISMATCH' ||
        code === 'RECIPE_PATH_MISMATCH' ||
        code === 'RECIPE_PREVIEW_INVALID' ||
        code === 'WORKFLOW_QUERY_PARAM_FORBIDDEN' ||
        code === 'WORKFLOW_QUERY_PARAM_INVALID'
      ) {
        return send(400, { ok: false, error: code, ...(detail ? { detail } : {}) });
      }
      return send(500, { ok: false, error: 'INTERNAL_ERROR' });
    }
  };
}
