'use strict';

const { createApp } = Vue;

const STATUS_TEXT = {
  done: '完成',
  complete: '完成',
  partial: '部分完成',
  failed: '失败',
  retry: '待重试',
  blocked: '阻断',
  deleted: '已删除',
  skipped: '跳过',
  pending: '待处理',
  unknown: '未知'
};

createApp({
  data() {
    return {
      tabs: [
        { id: 'overview', label: '总览' },
        { id: 'dashboards', label: '每日看板' },
        { id: 'batches', label: '批次' },
        { id: 'failures', label: '失败与重试' },
        { id: 'quotas', label: '配额目标' },
        { id: 'logs', label: '最近日志' },
        { id: 'auth', label: '账号授权' }
      ],
      activeTab: 'overview',
      autoRefresh: true,
      loading: false,
      error: '',
      generatedAt: '',
      overview: null,
      dashboards: null,
      dashboardDays: 14,
      dashboardPreview: null,
      batches: null,
      failures: null,
      quotas: null,
      logs: null,
      logFiles: [],
      auth: null,
      authLoading: false,
      frameLoaded: false,
      batchFilter: { q: '', enterprise: '', status: '', limit: 100 },
      runFilter: { ledger: '', status: '', q: '' },
      failureFilter: { status: 'all', enterprise: '' },
      logFilter: { file: '', limit: 200 },
      loaded: {
        overview: false,
        dashboards: false,
        batches: false,
        failures: false,
        quotas: false,
        logs: false,
        auth: false
      },
      drawer: { open: false, title: '', fields: [], note: '' },
      timer: null,
      keyHandler: null
    };
  },

  computed: {
    machineLabel() {
      return this.overview && this.overview.machine ? `机器 ${this.overview.machine}` : '机器 —';
    },
    failureBadge() {
      if (!this.overview) return 0;
      const c = this.overview.failures.counts;
      return (c.failed || 0) + (c.retry || 0) + (c.blocked || 0);
    },
    failureTotal() {
      if (!this.failures) return this.failureBadge;
      const c = this.failures.counts;
      return (c.failed || 0) + (c.retry || 0) + (c.blocked || 0);
    },
    sourceIssues() {
      if (!this.overview) return [];
      return this.overview.sources
        .filter((s) => s.required && (!s.exists || !s.jsonOk))
        .map((s) => `${s.label}${s.exists ? '解析失败' : '缺失'}`);
    },
    enterpriseOptions() {
      const names = new Set();
      if (this.overview) {
        for (const row of this.overview.progress.byEnterprise) names.add(row.name);
      }
      return [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    },
    runLedgerOptions() {
      return this.batches ? this.batches.runs.files : [];
    },
    quotaCards() {
      if (!this.quotas) return [];
      const score = (item) => (item.accounts ? item.accounts.length : 0) + (item.plan ? 5 : 0);
      return [...this.quotas.items].sort(
        (a, b) => score(b) - score(a) || a.label.localeCompare(b.label, 'zh-CN')
      );
    },
    filteredRuns() {
      if (!this.batches) return [];
      const q = this.runFilter.q.toLowerCase();
      return this.batches.runs.recent.filter((run) => {
        if (this.runFilter.ledger && run.ledgerId !== this.runFilter.ledger) return false;
        if (this.runFilter.status && run.status !== this.runFilter.status) return false;
        if (q) {
          const haystack = `${run.customer} ${run.note}`.toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      });
    },
    logText() {
      return this.logs && this.logs.selected ? this.logs.selected.lines.join('\n') : '';
    }
  },

  mounted() {
    this.loadOverview();
    this.keyHandler = (event) => {
      if (event.key === 'Escape') this.closeDrawer();
    };
    window.addEventListener('keydown', this.keyHandler);
    this.timer = setInterval(() => {
      if (!this.autoRefresh || document.hidden) return;
      if (this.loading) return;
      this.refreshCurrent(false);
    }, 30000);
  },

  beforeUnmount() {
    if (this.timer) clearInterval(this.timer);
    if (this.keyHandler) window.removeEventListener('keydown', this.keyHandler);
  },

  methods: {
    async api(path) {
      const res = await fetch(path, {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { error: text.slice(0, 200) };
      }
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    },

    async loadOverview() {
      this.loading = true;
      try {
        const data = await this.api('/api/overview');
        this.overview = data;
        this.generatedAt = data.generatedAt;
        this.loaded.overview = true;
        this.error = '';
      } catch (err) {
        this.error = `总览读取失败：${err.message}`;
      } finally {
        this.loading = false;
      }
    },

    async loadDashboards() {
      this.loading = true;
      try {
        const data = await this.api(`/api/dashboards?days=${this.dashboardDays}`);
        this.dashboards = data;
        this.generatedAt = data.generatedAt;
        this.loaded.dashboards = true;
        this.error = '';
      } catch (err) {
        this.error = `每日看板扫描失败：${err.message}`;
      } finally {
        this.loading = false;
      }
    },

    async loadBatches() {
      this.loading = true;
      try {
        const params = new URLSearchParams();
        if (this.batchFilter.q) params.set('q', this.batchFilter.q);
        if (this.batchFilter.enterprise) params.set('enterprise', this.batchFilter.enterprise);
        if (this.batchFilter.status) params.set('status', this.batchFilter.status);
        params.set('limit', String(this.batchFilter.limit));
        const data = await this.api(`/api/batches?${params.toString()}`);
        this.batches = data;
        this.generatedAt = data.generatedAt;
        this.loaded.batches = true;
        this.error = '';
      } catch (err) {
        this.error = `批次读取失败：${err.message}`;
      } finally {
        this.loading = false;
      }
    },

    async loadFailures() {
      this.loading = true;
      try {
        const params = new URLSearchParams();
        if (this.failureFilter.status !== 'all') params.set('status', this.failureFilter.status);
        if (this.failureFilter.enterprise) params.set('enterprise', this.failureFilter.enterprise);
        params.set('limit', '300');
        const data = await this.api(`/api/failures?${params.toString()}`);
        this.failures = data;
        this.generatedAt = data.generatedAt;
        this.loaded.failures = true;
        this.error = '';
      } catch (err) {
        this.error = `失败列表读取失败：${err.message}`;
      } finally {
        this.loading = false;
      }
    },

    async loadQuotas() {
      this.loading = true;
      try {
        const data = await this.api('/api/quotas');
        this.quotas = data;
        this.generatedAt = data.generatedAt;
        this.loaded.quotas = true;
        this.error = '';
      } catch (err) {
        this.error = `配额读取失败：${err.message}`;
      } finally {
        this.loading = false;
      }
    },

    async loadLogs() {
      this.loading = true;
      try {
        const params = new URLSearchParams();
        if (this.logFilter.file) params.set('file', this.logFilter.file);
        params.set('limit', String(this.logFilter.limit));
        const data = await this.api(`/api/logs?${params.toString()}`);
        this.logs = data;
        this.logFiles = data.files || [];
        if (data.selected && data.selected.file) this.logFilter.file = data.selected.file;
        this.generatedAt = data.generatedAt;
        this.loaded.logs = true;
        this.error = '';
      } catch (err) {
        this.error = `日志读取失败：${err.message}`;
      } finally {
        this.loading = false;
      }
    },

    async loadAuth(force = false, silent = false) {
      if (!silent) this.authLoading = true;
      try {
        const hadFrame = Boolean(this.auth && this.auth.reachable && this.auth.frame && this.auth.frame.allowed);
        const data = await this.api(`/api/auth-manager${force ? '?probe=1' : ''}`);
        this.auth = data;
        this.loaded.auth = true;
        if (!hadFrame) this.frameLoaded = false;
        this.error = '';
      } catch (err) {
        this.error = `授权中心探测失败：${err.message}`;
      } finally {
        if (!silent) this.authLoading = false;
      }
    },

    switchTab(id) {
      this.activeTab = id;
      if (!this.loaded[id]) {
        if (id === 'dashboards') this.loadDashboards();
        if (id === 'batches') this.loadBatches();
        if (id === 'failures') this.loadFailures();
        if (id === 'quotas') this.loadQuotas();
        if (id === 'logs') this.loadLogs();
        if (id === 'auth') this.loadAuth(false);
      }
    },

    refreshCurrent(manual) {
      const tab = this.activeTab;
      if (tab === 'overview') return this.loadOverview();
      if (tab === 'dashboards') return this.loadDashboards();
      if (tab === 'batches') return this.loadBatches();
      if (tab === 'failures') return this.loadFailures();
      if (tab === 'quotas') return this.loadQuotas();
      if (tab === 'logs') return this.loadLogs();
      if (tab === 'auth') return this.loadAuth(manual === true, !manual);
      return undefined;
    },

    setFailureStatus(status) {
      this.failureFilter.status = status;
      this.loadFailures();
    },

    applyRunFilter() {
      // computed filteredRuns 自动响应；保留方法便于模板与后续扩展
    },

    clearRunFilter() {
      this.runFilter = { ledger: '', status: '', q: '' };
    },

    previewDashboard(item) {
      if (!item) return;
      this.dashboardPreview = item;
      this.switchTab('dashboards');
    },

    openOverviewDashboard() {
      const latest = this.overview && this.overview.dashboard ? this.overview.dashboard.latest : null;
      if (!latest) return;
      this.previewDashboard({ ...latest, generated: true });
    },

    closeDashboardPreview() {
      this.dashboardPreview = null;
    },

    openDashboardDrawer(item) {
      const commands = this.dashboards ? this.dashboards.commands : null;
      const htmlOnly = commands
        ? commands.htmlOnly.replace('<YYYY-MM-DD>', item.date)
        : 'runtime\\node\\node.exe publish-pipeline\\scripts\\day_dashboard.js --date ' + item.date;
      const pipeline = commands
        ? commands.pipeline.replace('<YYYY-MM-DD>', item.date)
        : 'runtime\\node\\node.exe publish-pipeline\\scripts\\daily_dashboard_cron.js --date ' + item.date;
      this.drawer = {
        open: true,
        title: `未生成 · ${item.date}`,
        fields: [
          { label: '日期', value: item.date },
          { label: '状态', value: '未生成' },
          { label: '计划任务', value: commands ? commands.scheduledTask : 'PublishCenter-DailyDashboard（每日 08:40）' },
          { label: '只生成 HTML', value: htmlOnly, mono: true },
          { label: '完整流水线', value: pipeline, mono: true }
        ],
        note: '状态台是只读的，不会执行上述命令、不会部署看板，也不会推送早报。'
      };
    },

    openRunDrawer(run) {
      this.drawer = {
        open: true,
        title: '运行台账详情',
        fields: [
          { label: '来源', value: run.ledgerLabel },
          { label: '文件', value: run.file, mono: true },
          { label: '日期', value: run.date },
          { label: '客户', value: run.customer },
          { label: '状态', value: this.runStatusText(run.status) },
          { label: '时间', value: run.at }
        ],
        note: run.note
      };
    },

    openFailureDrawer(item) {
      this.drawer = {
        open: true,
        title: '失败条目详情',
        fields: [
          { label: '状态', value: this.runStatusText(item.status) },
          { label: '企业', value: item.enterprise },
          { label: '任务', value: item.task, mono: true },
          { label: '平台', value: item.platform },
          { label: '键', value: item.key, mono: true },
          { label: '时间', value: this.fmtDateTime(item.tsIso) },
          {
            label: '链接',
            value: item.url || '—',
            mono: true,
            href: this.isHttp(item.url) ? item.url : ''
          }
        ],
        note: ''
      };
    },

    closeDrawer() {
      this.drawer.open = false;
    },

    overallClass(level) {
      const value = String(level || '').toLowerCase();
      if (value === 'ok' || value === 'good') return 'badge-ok';
      if (value === 'warn' || value === 'warning') return 'badge-warn';
      if (value === 'bad' || value === 'fail' || value === 'error') return 'badge-bad';
      return 'badge-muted';
    },

    onFrameLoad() {
      this.frameLoaded = true;
    },

    num(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return value == null ? '—' : String(value);
      return n.toLocaleString('zh-CN');
    },

    fmtTime(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    },

    fmtDateTime(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    },

    fmtBytes(size) {
      const n = Number(size) || 0;
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / 1024 / 1024).toFixed(1)} MB`;
    },

    runStatusText(status) {
      return STATUS_TEXT[status] || String(status || '未知');
    },

    runStatusClass(status) {
      if (status === 'done' || status === 'complete') return 'badge-ok';
      if (status === 'retry' || status === 'partial' || status === 'pending') return 'badge-warn';
      if (status === 'failed' || status === 'blocked') return 'badge-bad';
      return 'badge-muted';
    },

    verdictClass(verdict) {
      const v = String(verdict || '').toUpperCase();
      if (v === 'OK') return 'badge-ok';
      if (v === 'WARN' || v === 'PARTIAL' || v === 'MISMATCH') return 'badge-warn';
      if (v === 'FAIL' || v === 'ERROR' || v === 'MISSING') return 'badge-bad';
      return 'badge-muted';
    },

    ageDays(ts) {
      const n = Number(ts);
      if (!Number.isFinite(n) || n <= 0) return '—';
      const days = Math.floor((Date.now() - n) / 86400000);
      return days <= 0 ? '今天' : `${days} 天`;
    },

    isHttp(url) {
      return typeof url === 'string' && /^https?:\/\//i.test(url);
    },

    quotaKindLabel(kind) {
      if (kind === 'selfmedia-plan') return '年度计划';
      return '每日目标';
    }
  }
}).mount('#app');
