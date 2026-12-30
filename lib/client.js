/**
 * 沙箱校验设置页。
 *
 * 表单读写全部走宿主的 configForms：本插件在 Host 侧导出 schemastery Config，
 * 所有可热更新字段标记为 volatile，Host 因此把该命名空间交给设置页。
 * 页面使用公开的 settings.section / settings.section.icon 与 plugins.bundle.settings 插槽（以及平台自带的 react），
 * 不依赖官方设置页的私有组件，也不打包第三方前端库。
 */
window.__ModuleLoader__.load({
  id: '@kittensleepwalk/dsh-sandbox-gate',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var API = '/dsh-sandbox-gate/settings'
    var NAMESPACE = 'sandbox-gate'
    var SECTION_ID = 'sandbox-gate'
    var STYLE_ID = 'ksg-settings-style'

    var GROUPS = [
      {
        id: 'paths',
        title: '沙箱与档案',
        desc: '这些路径决定 sbox 副本从哪里来、主机档案在哪里。留空表示恢复继承值（环境变量或自动定位）。',
        wide: true,
        fields: [
          { key: 'sandboxRoot', path: ['sandboxRoot'], kind: 'text', label: '沙盒根目录', hint: '沙盒副本和运行记录的根目录。', placeholder: '留空使用继承值' },
          { key: 'hostDshHome', path: ['hostDshHome'], kind: 'text', label: '主机 DSH_HOME', hint: '留空时自动定位当前 DSH 的配置目录。', placeholder: '留空自动定位' },
          { key: 'hostProfileDir', path: ['hostProfileDir'], kind: 'text', label: '主机 profile 目录', hint: '留空时自动定位当前 profile 目录。', placeholder: '留空自动定位' },
          { key: 'baselineProfile', path: ['baselineProfile'], kind: 'text', label: '基线 profile 名', hint: '只影响沙盒校验时用于基线的默认 profile 解析。', placeholder: '例如 web' },
          { key: 'offlineStageDir', path: ['offlineStageDir'], kind: 'text', label: '文件级安装中转目录', hint: '离线安装时插件副本的中转位置；留空使用 DSH 安装根。', placeholder: '留空使用 DSH 安装根' }
        ]
      },
      {
        id: 'gpu',
        title: 'GPU 与并发',
        desc: '只有 GPU 使用率和显存占用都低于阈值，沙盒校验才会开始排队占用显卡。',
        fields: [
          { key: 'gpu.enabled', path: ['gpu', 'enabled'], kind: 'boolean', label: '启用 GPU 校验', hint: '无 GPU 卡或不想排队等卡时关闭。' },
          { key: 'gpu.utilMax', path: ['gpu', 'utilMax'], kind: 'number', label: 'GPU 利用率上限', min: 0, max: 100, step: 1, unit: '%', hint: '低于此值才算空闲。' },
          { key: 'gpu.memMaxPct', path: ['gpu', 'memMaxPct'], kind: 'number', label: '显存占用上限', min: 0, max: 100, step: 1, unit: '%', hint: '低于此值才算空闲。' },
          { key: 'gpu.samples', path: ['gpu', 'samples'], kind: 'number', label: '连续采样次数', min: 1, max: 30, step: 1, unit: '次', hint: '连续多次采样为空闲才认为显卡可用。' },
          { key: 'gpu.intervalMs', path: ['gpu', 'intervalMs'], kind: 'number', label: '采样间隔', min: 100, max: 60000, step: 100, unit: 'ms', hint: '两次采样之间的间隔，必须为 100 的倍数。' }
        ]
      },
      {
        id: 'runtime',
        title: '启动与稳定性',
        desc: '冷启动超时、重启次数与运行记录保留数量。',
        fields: [
          { key: 'portBase', path: ['portBase'], kind: 'number', label: '沙盒 GUI 起始端口', min: 1024, max: 65535, step: 1, hint: '不能落在禁用端口列表中；冲突时会自动避让。' },
          { key: 'forbiddenPorts', path: ['forbiddenPorts'], kind: 'array', itemKind: 'number', separator: 'comma', label: '保留端口列表', hint: '逗号或换行分隔，1–65535 的整数；清空并保存表示覆盖为空列表。' },
          { key: 'bootTimeoutSec', path: ['bootTimeoutSec'], kind: 'number', label: '单次启动超时', min: 1, max: 1800, step: 1, unit: '秒', hint: '超过此时间冷启动判失败。' },
          { key: 'bootSlowMs', path: ['bootSlowMs'], kind: 'number', label: '启动偏慢告警阈值', min: 0, max: 600000, step: 100, unit: 'ms', hint: '启动时间超过阈值时给出告警。' },
          { key: 'stabilitySec', path: ['stabilitySec'], kind: 'number', label: '稳定性观察时间', min: 0, max: 3600, step: 1, unit: '秒', hint: '启动后静默观察的时长。' },
          { key: 'restartCycles', path: ['restartCycles'], kind: 'number', label: '冷重启次数', min: 0, max: 20, step: 1, unit: '次', hint: '验收期间重复冷启动的轮数。' },
          { key: 'maxRunsKept', path: ['maxRunsKept'], kind: 'number', label: '保留运行记录数', min: 1, max: 100, step: 1, unit: '条', hint: '超出后清理最旧的运行记录。' }
        ]
      },
      {
        id: 'exclude',
        title: '排除项',
        desc: '沙盒内不参与验收的插件。',
        fields: [
          { key: 'excludePlugins', path: ['excludePlugins'], kind: 'array', itemKind: 'string', separator: 'newline', label: '排除的插件名', hint: '每行一个（也接受逗号）。清空并保存表示覆盖为空列表。' }
        ]
      }
    ]

    var FIELDS = []
    for (var gi = 0; gi < GROUPS.length; gi++) {
      var gf = GROUPS[gi].fields
      for (var fi = 0; fi < gf.length; fi++) FIELDS.push(gf[fi])
    }
    var FIELD_BY_KEY = {}
    for (var fk = 0; fk < FIELDS.length; fk++) FIELD_BY_KEY[FIELDS[fk].key] = FIELDS[fk]

    function hasOwn(obj, key) {
      return !!obj && Object.prototype.hasOwnProperty.call(obj, key)
    }

    function getPath(obj, path) {
      var cur = obj
      for (var i = 0; i < path.length; i++) {
        if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
        if (!hasOwn(cur, path[i])) return undefined
        cur = cur[path[i]]
      }
      return cur
    }

    function hasPath(obj, path) {
      var cur = obj
      for (var i = 0; i < path.length; i++) {
        if (cur === null || cur === undefined || typeof cur !== 'object') return false
        if (!hasOwn(cur, path[i])) return false
        cur = cur[path[i]]
      }
      return true
    }

    function formatInput(field, value) {
      if (field.kind === 'boolean') return Boolean(value)
      if (field.kind === 'array') {
        if (!Array.isArray(value)) return value === null || value === undefined ? '' : String(value)
        return value.join(field.separator === 'newline' ? '\n' : ', ')
      }
      return value === null || value === undefined ? '' : String(value)
    }

    function parseInput(field, raw) {
      if (field.kind === 'boolean') return { value: Boolean(raw) }
      var text = raw === null || raw === undefined ? '' : String(raw).trim()
      if (field.kind === 'text') {
        if (!text) return { unset: true }
        return { value: text }
      }
      if (field.kind === 'array') {
        if (!text) return { value: [] }
        var parts = text.split(field.separator === 'newline' ? /[\r\n,，;；]+/ : /[\s,，;；]+/)
        var out = []
        for (var i = 0; i < parts.length; i++) {
          var part = parts[i].trim()
          if (!part) continue
          if (field.itemKind === 'number') {
            if (!/^\d+$/.test(part)) return { error: '端口必须是 1–65535 的整数' }
            var num = Number(part)
            if (!Number.isSafeInteger(num) || num < 1 || num > 65535) return { error: '端口必须是 1–65535 的整数' }
            if (out.indexOf(num) === -1) out.push(num)
          } else if (out.indexOf(part) === -1) {
            out.push(part)
          }
        }
        return { value: out }
      }
      if (field.kind === 'number') {
        if (!text) return { unset: true }
        if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(text)) return { error: '请输入数字' }
        var n = Number(text)
        if (!isFinite(n)) return { error: '请输入有效数字' }
        if (typeof field.min === 'number' && n < field.min) return { error: '不能小于 ' + field.min }
        if (typeof field.max === 'number' && n > field.max) return { error: '不能大于 ' + field.max }
        var step = typeof field.step === 'number' ? field.step : 1
        if (step === 1 && Math.floor(n) !== n) return { error: '必须是整数' }
        if (step > 1) {
          if (Math.floor(n) !== n) return { error: '必须是整数' }
          var anchor = typeof field.min === 'number' ? field.min : 0
          var rem = Math.abs((n - anchor) % step)
          if (rem > 1e-9 && Math.abs(rem - step) > 1e-9) return { error: '必须是 ' + step + ' 的倍数' }
        }
        return { value: n }
      }
      return { unset: true }
    }

    function sameValue(a, b) {
      if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
        for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
        return true
      }
      return a === b
    }

    function pickNamespace(ctx) {
      try {
        var mirror = ctx.configForms.describe()
        var snap = mirror.getSnapshot()
        var list = snap && snap.view && snap.view.namespaces
        if (Array.isArray(list)) {
          for (var i = 0; i < list.length; i++) {
            var ns = list[i] && (list[i].ns || list[i].namespace || list[i].id)
            if (typeof ns === 'string' && (ns === NAMESPACE || ns === 'include:' + NAMESPACE || /(^|:)sandbox-gate$/.test(ns))) return ns
          }
        }
      } catch (_error) {
        /* 描述镜像尚未就绪时先用约定命名空间 */
      }
      return NAMESPACE
    }

    function useConfigForm(ctx) {
      var holderRef = useRef(null)
      if (!holderRef.current) {
        holderRef.current = { mirror: null, descOff: null, ns: null, form: null, formOff: null }
      }
      var state = useState(null)
      var snapshot = state[0]
      var setSnapshot = state[1]
      var nsState = useState(NAMESPACE)
      var ns = nsState[0]
      var setNs = nsState[1]

      useEffect(function () {
        var holder = holderRef.current
        var alive = true

        function attach(nextNs) {
          if (!alive || holder.ns === nextNs) return
          if (holder.formOff) {
            try { holder.formOff() } catch (_error) { /* ignore */ }
            holder.formOff = null
          }
          var form
          try {
            form = ctx.configForms.get(nextNs)
          } catch (_error) {
            // The settings service can describe a namespace before the named form is usable.
            // Keep the page mounted and retry when the description changes.
            holder.ns = null
            holder.form = null
            setSnapshot(null)
            return
          }
          holder.ns = nextNs
          holder.form = form
          var emit = function () {
            if (!alive) return
            setSnapshot(form.getSnapshot())
            setNs(nextNs)
          }
          holder.formOff = form.subscribe(emit)
          emit()
        }

        function choose() {
          attach(pickNamespace(ctx))
        }

        try {
          holder.mirror = ctx.configForms.describe()
        } catch (_error) {
          holder.mirror = null
        }
        choose()
        if (holder.mirror && typeof holder.mirror.subscribe === 'function') {
          holder.descOff = holder.mirror.subscribe(choose)
        }
        try {
          if (holder.mirror && typeof holder.mirror.ensure === 'function') holder.mirror.ensure()
        } catch (_error) { /* ignore */ }

        return function () {
          alive = false
          if (holder.formOff) {
            try { holder.formOff() } catch (_error) { /* ignore */ }
            holder.formOff = null
          }
          if (holder.descOff) {
            try { holder.descOff() } catch (_error) { /* ignore */ }
            holder.descOff = null
          }
        }
      }, [])

      return {
        snapshot: snapshot,
        ns: ns,
        form: function () { return holderRef.current && holderRef.current.form }
      }
    }

    function fetchMeta(onMeta, onError) {
      fetch(API + '/meta', { cache: 'no-store', headers: { Accept: 'application/json' } })
        .then(function (response) {
          return response.text().then(function (raw) {
            var json = null
            try { json = raw ? JSON.parse(raw) : null } catch (_error) { json = null }
            if (!response.ok || !json || json.ok !== true || !json.config) {
              throw new Error((json && (json.error || json.message)) || ('HTTP ' + response.status))
            }
            return json.config
          })
        })
        .then(function (config) { onMeta(config); onError(null) })
        .catch(function (error) { onError(String((error && error.message) || error)) })
    }

    function fieldId(field) {
      return 'ksg-' + String(field.key).replace(/[^a-zA-Z0-9_-]/g, '-')
    }

    function ResolvedInfo(props) {
      var meta = props.meta
      var metaError = props.metaError
      if (metaError) {
        return h('section', { className: 'ksg-card ksg-resolved' },
          h('h2', { className: 'ksg-card-title' }, '当前生效解析'),
          h('p', { className: 'ksg-note' }, '只读解析信息暂不可用：' + metaError)
        )
      }
      if (!meta) return null
      var rows = [
        ['沙盒根目录', meta.sandboxRoot],
        ['主机 DSH_HOME', meta.hostDshHome],
        ['主机 profile 目录', meta.hostProfileDir],
        ['当前 profile', meta.hostProfileName],
        ['基线 profile', meta.baselineProfile],
        ['核心版本', meta.coreVersion || '由实际安装版本决定']
      ]
      return h('section', { className: 'ksg-card ksg-resolved' },
        h('h2', { className: 'ksg-card-title' }, '当前生效解析'),
        h('p', { className: 'ksg-card-desc' }, '由宿主在保存后即时计算；用于确认路径与档案探测结果。'),
        h('div', { className: 'ksg-resolved-grid' },
          rows.map(function (row) {
            return h('div', { className: 'ksg-resolved-row', key: row[0] },
              h('span', { className: 'ksg-resolved-label' }, row[0]),
              h('code', { className: 'ksg-resolved-value' }, row[1] === null || row[1] === undefined || row[1] === '' ? '（未设置）' : String(row[1]))
            )
          })
        )
      )
    }

    function makeSection(ctx) {
      return function SandboxGateSection(props) {
      var subject = props && props.subject
      var embedded = false
      if (subject !== undefined && subject !== null) {
        if (subject.kind !== 'bundle' || !subject.pkg || subject.pkg.name !== '@kittensleepwalk/dsh-sandbox-gate') {
          return null
        }
        embedded = true
      }
      var formApi = useConfigForm(ctx)
      var snapshot = formApi.snapshot
      var form = formApi.form()
      var ns = formApi.ns

      var draftState = useState({})
      var draft = draftState[0]
      var setDraft = draftState[1]
      var touchedState = useState({})
      var touched = touchedState[0]
      var setTouched = touchedState[1]
      var resetsState = useState({})
      var resets = resetsState[0]
      var setResets = resetsState[1]
      var errorsState = useState({})
      var errors = errorsState[0]
      var setErrors = errorsState[1]
      var savingState = useState(false)
      var saving = savingState[0]
      var setSaving = savingState[1]
      var saveMsgState = useState(null)
      var saveMsg = saveMsgState[0]
      var setSaveMsg = saveMsgState[1]
      var metaState = useState(null)
      var meta = metaState[0]
      var setMeta = metaState[1]
      var metaErrorState = useState(null)
      var metaError = metaErrorState[0]
      var setMetaError = metaErrorState[1]
      var initRef = useRef({ ns: null, initialized: false })

      function initializeFrom(snap) {
        if (!snap || snap.status !== 'ready') return
        var next = {}
        for (var i = 0; i < FIELDS.length; i++) {
          var field = FIELDS[i]
          next[field.key] = formatInput(field, getPath(snap.value, field.path))
        }
        setDraft(next)
        setTouched({})
        setResets({})
        setErrors({})
      }

      function refreshMeta() {
        fetchMeta(setMeta, setMetaError)
      }

      useEffect(function () {
        refreshMeta()
      }, [])

      useEffect(function () {
        var init = initRef.current
        if (snapshot && snapshot.status === 'ready') {
          if (init.ns !== ns) {
            init.ns = ns
            init.initialized = false
          }
          if (!init.initialized) {
            initializeFrom(snapshot)
            init.initialized = true
          }
        } else if (snapshot && snapshot.status === 'unavailable') {
          init.initialized = false
        }
      }, [snapshot, ns])

      function changeField(field, value) {
        setDraft(function (prev) {
          var next = Object.assign({}, prev)
          next[field.key] = value
          return next
        })
        setTouched(function (prev) {
          var next = Object.assign({}, prev)
          next[field.key] = true
          return next
        })
        setResets(function (prev) {
          var next = Object.assign({}, prev)
          delete next[field.key]
          return next
        })
        setErrors(function (prev) {
          if (!hasOwn(prev, field.key)) return prev
          var next = Object.assign({}, prev)
          delete next[field.key]
          return next
        })
        setSaveMsg(null)
      }

      function resetField(field) {
        var base = snapshot ? getPath(snapshot.base, field.path) : undefined
        setDraft(function (prev) {
          var next = Object.assign({}, prev)
          next[field.key] = formatInput(field, base)
          return next
        })
        setTouched(function (prev) {
          var next = Object.assign({}, prev)
          next[field.key] = true
          return next
        })
        setResets(function (prev) {
          var next = Object.assign({}, prev)
          next[field.key] = true
          return next
        })
        setErrors(function (prev) {
          if (!hasOwn(prev, field.key)) return prev
          var next = Object.assign({}, prev)
          delete next[field.key]
          return next
        })
        setSaveMsg(null)
      }

      function save() {
        if (!form || !snapshot || snapshot.status !== 'ready' || !snapshot.writable) return
        var latest = form.getSnapshot()
        if (latest.status !== 'ready' || !latest.writable) return
        var ops = []
        var nextErrors = {}
        for (var i = 0; i < FIELDS.length; i++) {
          var field = FIELDS[i]
          if (!touched[field.key]) continue
          if (resets[field.key]) {
            ops.push({ op: 'unset', path: field.path.slice() })
            continue
          }
          var parsed = parseInput(field, draft[field.key])
          if (parsed.error) {
            nextErrors[field.key] = parsed.error
            continue
          }
          if (parsed.unset) {
            if (hasPath(latest.user, field.path)) ops.push({ op: 'unset', path: field.path.slice() })
            continue
          }
          var current = getPath(latest.value, field.path)
          if (!sameValue(parsed.value, current)) {
            ops.push({ op: 'set', path: field.path.slice(), value: parsed.value })
          }
        }
        if (Object.keys(nextErrors).length) {
          setErrors(nextErrors)
          setSaveMsg({ kind: 'error', text: '请先修正标出的字段。' })
          return
        }
        if (!ops.length) {
          setSaveMsg({ kind: 'info', text: '没有需要保存的更改。' })
          return
        }
        setErrors({})
        setSaving(true)
        setSaveMsg(null)
        form.mutate(ops, latest.revision).then(function (accepted) {
          setSaving(false)
          if (!accepted) {
            setSaveMsg({ kind: 'error', text: '保存被宿主拒绝：可能是只读、校验失败或设置已被其他窗口修改。' })
            return
          }
          initializeFrom(form.getSnapshot())
          setSaveMsg({ kind: 'ok', text: '已保存，配置已热更新。' })
          refreshMeta()
        }).catch(function (error) {
          setSaving(false)
          setSaveMsg({ kind: 'error', text: '保存失败：' + String((error && error.message) || error) })
        })
      }

      function discard() {
        if (!snapshot) return
        initializeFrom(snapshot)
        setSaveMsg(null)
      }

      function renderField(field) {
        var overridden = !!(snapshot && hasPath(snapshot.user, field.path))
        var isReset = !!resets[field.key]
        var value = draft[field.key]
        var id = fieldId(field)
        var disabled = !snapshot || !snapshot.writable || saving || snapshot.status !== 'ready'
        var input
        if (field.kind === 'boolean') {
          input = h('label', { className: 'ksg-toggle' },
            h('input', {
              id: id,
              type: 'checkbox',
              checked: Boolean(value),
              disabled: disabled,
              onChange: function (event) { changeField(field, event.target.checked) }
            }),
            h('span', null, value ? '已开启' : '已关闭')
          )
        } else if (field.kind === 'array') {
          input = h('textarea', {
            id: id,
            className: 'ksg-input ksg-textarea',
            rows: field.separator === 'newline' ? 4 : 2,
            value: value === null || value === undefined ? '' : String(value),
            placeholder: isReset ? '保存后恢复继承值' : '留空表示覆盖为空列表',
            disabled: disabled,
            spellCheck: false,
            onChange: function (event) { changeField(field, event.target.value) }
          })
        } else {
          input = h('input', {
            id: id,
            className: 'ksg-input',
            type: field.kind === 'number' ? 'number' : 'text',
            min: field.kind === 'number' ? field.min : undefined,
            max: field.kind === 'number' ? field.max : undefined,
            step: field.kind === 'number' ? field.step : undefined,
            value: value === null || value === undefined ? '' : String(value),
            placeholder: isReset ? '保存后恢复继承值' : (field.placeholder || ''),
            disabled: disabled,
            spellCheck: false,
            onChange: function (event) { changeField(field, event.target.value) }
          })
        }
        var canReset = overridden || !!touched[field.key]
        return h('div', { className: 'ksg-field', key: field.key },
          h('div', { className: 'ksg-field-head' },
            h('label', { className: 'ksg-field-label', htmlFor: id }, field.label),
            overridden ? h('span', { className: 'ksg-badge ksg-badge-override' }, '已覆盖') : null,
            isReset ? h('span', { className: 'ksg-badge ksg-badge-reset' }, '将恢复继承') : null,
            canReset ? h('button', {
              type: 'button',
              className: 'ksg-link',
              disabled: disabled,
              onClick: function () { resetField(field) }
            }, '恢复继承') : null
          ),
          input,
          h('div', { className: 'ksg-hint' }, field.hint),
          errors[field.key] ? h('div', { className: 'ksg-error', role: 'alert' }, errors[field.key]) : null
        )
      }

      var status = snapshot ? snapshot.status : 'loading'
      var writable = !!(snapshot && snapshot.writable)
      var hasChanges = Object.keys(touched).length > 0
      var n = Object.keys(touched).length

      var header = h('header', { className: embedded ? 'ksg-header ksg-header-embedded' : 'ksg-header' },
        h('div', { className: 'ksg-head-copy' },
          h(embedded ? 'h2' : 'h1', { className: 'ksg-title' }, '沙箱校验'),
          h('p', { className: 'ksg-subtitle' }, embedded
            ? '沙盒副本、GPU 排队、启动稳定性与排除插件。'
            : '设置沙盒副本、GPU 排队、启动稳定性和排除插件。修改保存后立即热更新，无需重挂插件。')
        ),
        h('div', { className: 'ksg-header-side' },
          h('div', { className: 'ksg-actions' },
            h('button', {
              type: 'button',
              className: 'ksg-btn',
              disabled: saving || !hasChanges,
              onClick: discard
            }, '放弃更改'),
            h('button', {
              type: 'button',
              className: 'ksg-btn ksg-btn-primary',
              disabled: saving || !hasChanges || !writable || status !== 'ready',
              onClick: save
            }, saving ? '保存中…' : (n ? '保存（' + n + ' 项）' : '保存'))
          ),
          h('span', { className: 'ksg-emblem', role: 'img', 'aria-label': '我的徽记' },
            h('img', { src: API + '/ui-asset?name=emblem', alt: '', draggable: false })
          )
        )
      )

      if (status === 'loading') {
        return h('div', { className: 'ksg-root' }, header,
          h('section', { className: 'ksg-card ksg-message-card' }, '正在读取插件配置…')
        )
      }
      if (status === 'unavailable') {
        return h('div', { className: 'ksg-root' }, header,
          h('section', { className: 'ksg-card ksg-message-card' },
            h('strong', null, '该插件的设置命名空间当前未服务。'),
            h('p', { className: 'ksg-hint' }, '请确认插件已启用并重启 DSH；页面使用的命名空间为「' + ns + '」。')
          )
        )
      }

      return h('div', { className: embedded ? 'ksg-root ksg-bundle-settings' : 'ksg-root' },
        header,
        !writable ? h('div', { className: 'ksg-banner ksg-banner-warning', role: 'status' }, '本部署的设置为只读，只能查看继承值。') : null,
        saveMsg ? h('div', { className: 'ksg-banner ksg-banner-' + saveMsg.kind, role: 'status' }, saveMsg.text) : null,
        GROUPS.map(function (group) {
          return h('section', { className: 'ksg-card', key: group.id },
            h('h2', { className: 'ksg-card-title' }, group.title),
            h('p', { className: 'ksg-card-desc' }, group.desc),
            h('div', { className: group.wide ? 'ksg-grid ksg-grid-1' : 'ksg-grid' },
              group.fields.map(renderField)
            )
          )
        }),
          h(ResolvedInfo, { meta: meta, metaError: metaError })
        )
      }
    }

    function SigilMark(props) {
      var size = props && Number(props.size) > 0 ? Number(props.size) : 16
      function maskUrl(name) {
        return 'url("' + API + '/ui-asset?name=' + name + '")'
      }
      function layer(mask, color) {
        return h('span', {
          'aria-hidden': 'true',
          style: {
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            height: '100%',
            backgroundColor: color,
            WebkitMaskImage: mask,
            maskImage: mask,
            WebkitMaskRepeat: 'no-repeat',
            maskRepeat: 'no-repeat',
            WebkitMaskPosition: 'center',
            maskPosition: 'center',
            WebkitMaskSize: 'contain',
            maskSize: 'contain'
          }
        })
      }
      return h('span', {
        'aria-hidden': 'true',
        style: {
          position: 'relative',
          display: 'inline-block',
          width: size,
          height: size,
          flex: '0 0 auto',
          verticalAlign: 'middle'
        }
      },
        layer(maskUrl('logo-sigil-line'), 'currentColor'),
        layer(maskUrl('logo-sigil-flame'), '#F47910')
      )
    }

    function mountStyle() {
      if (typeof document === 'undefined') return null
      var existing = document.getElementById(STYLE_ID)
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing)
      var style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = [
        '.ksg-root{display:flex;flex-direction:column;gap:16px;width:100%;max-width:980px;color:var(--dsw-alias-label-primary,#1f2329);font-family:inherit;box-sizing:border-box}',
        '.ksg-root *{box-sizing:border-box}',
        '.ksg-header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:4px 0 16px;border-bottom:1px solid var(--dsw-alias-border-l2,#e2e5eb)}',
        '.ksg-header-embedded{align-items:center;padding:2px 0 16px}',
        '.ksg-root.ksg-bundle-settings{max-width:none}',
        '.ksg-head-copy{min-width:0;flex:1 1 auto}',
        '.ksg-header-side{display:flex;align-items:center;justify-content:flex-end;gap:16px;flex-wrap:wrap}',
        '.ksg-title{margin:0;font-size:20px;font-weight:650;line-height:1.35}',
        '.ksg-subtitle{margin:6px 0 0;color:var(--dsw-alias-label-secondary,#6b7280);font-size:13px;line-height:1.6;max-width:680px}',
        '.ksg-header-embedded .ksg-title{font-size:18px;font-weight:600;letter-spacing:.01em}',
        '.ksg-header-embedded .ksg-subtitle{margin:3px 0 0;font-size:12px;line-height:1.5;max-width:640px}',
        '.ksg-emblem{flex:0 0 auto;display:block;width:66px;height:66px;border-radius:50%;overflow:hidden;filter:drop-shadow(0 2px 6px rgba(0,0,0,.18));user-select:none}',
        '.ksg-emblem>img{display:block;width:100%;height:100%;object-fit:cover}',
        '.ksg-header-embedded .ksg-emblem{width:46px;height:46px}',
        '.ksg-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.ksg-btn{height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2,#d9dde5);border-radius:8px;background:var(--dsw-alias-bg-elevated,#fff);color:inherit;font:inherit;font-size:13px;cursor:pointer}',
        '.ksg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#f3f5f8)}',
        '.ksg-btn:disabled{opacity:.5;cursor:not-allowed}',
        '.ksg-btn-primary{border-color:var(--dsw-alias-state-success-primary,#2f7d5b);background:var(--dsw-alias-state-success-primary,#2f7d5b);color:#fff}',
        '.ksg-btn-primary:hover:not(:disabled){background:var(--dsw-alias-state-success-primary,#2f7d5b);filter:brightness(.95)}',
        '.ksg-card{padding:18px 20px;border:1px solid var(--dsw-alias-border-l2,#e2e5eb);border-radius:12px;background:var(--dsw-alias-bg-elevated,#fff)}',
        '.ksg-card-title{margin:0 0 6px;font-size:15px;font-weight:650}',
        '.ksg-card-desc{margin:0 0 14px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:12.5px;line-height:1.55}',
        '.ksg-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 18px}',
        '.ksg-grid-1{grid-template-columns:1fr}',
        '.ksg-field{display:flex;flex-direction:column;gap:6px;min-width:0}',
        '.ksg-field-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
        '.ksg-field-label{font-size:13px;font-weight:550}',
        '.ksg-input{width:100%;height:34px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2,#d9dde5);border-radius:8px;background:var(--dsw-alias-bg-base,#fff);color:inherit;font:inherit;font-size:13px;line-height:1.4}',
        '.ksg-input:focus{outline:2px solid var(--dsw-alias-state-success-primary,#2f7d5b);outline-offset:-1px}',
        '.ksg-input:disabled{opacity:.6;cursor:not-allowed}',
        '.ksg-textarea{height:auto;min-height:64px;resize:vertical;line-height:1.55}',
        '.ksg-hint{color:var(--dsw-alias-label-secondary,#6b7280);font-size:11.5px;line-height:1.5}',
        '.ksg-error{color:var(--dsw-alias-danger,#b42318);font-size:12px;line-height:1.5}',
        '.ksg-toggle{display:inline-flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;min-height:34px}',
        '.ksg-toggle input{width:16px;height:16px;accent-color:var(--dsw-alias-state-success-primary,#2f7d5b)}',
        '.ksg-badge{display:inline-flex;align-items:center;height:19px;padding:0 6px;border-radius:999px;font-size:11px;line-height:1;white-space:nowrap}',
        '.ksg-badge-override{color:var(--dsw-alias-state-success-primary,#2f7d5b);background:var(--dsw-alias-fill-tsp-secondary,#eef7f2)}',
        '.ksg-badge-reset{color:#8a5a00;background:#fff4d6}',
        '.ksg-link{margin-left:auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:11.5px;cursor:pointer;padding:2px 0;text-decoration:underline;text-underline-offset:2px}',
        '.ksg-link:disabled{opacity:.5;cursor:not-allowed}',
        '.ksg-message-card{font-size:13px;line-height:1.6}',
        '.ksg-banner{padding:9px 12px;border-radius:8px;font-size:12.5px;line-height:1.5;border:1px solid transparent}',
        '.ksg-banner-ok{color:var(--dsw-alias-state-success-primary,#2f7d5b);background:var(--dsw-alias-fill-tsp-secondary,#eef7f2);border-color:var(--dsw-alias-border-l2,#dcefe4)}',
        '.ksg-banner-error{color:var(--dsw-alias-danger,#b42318);background:#fff4f2;border-color:#f4cfca}',
        '.ksg-banner-info{color:var(--dsw-alias-label-secondary,#6b7280);background:var(--dsw-alias-fill-tsp-secondary,#f4f6f8);border-color:var(--dsw-alias-border-l2,#e2e5eb)}',
        '.ksg-banner-warning{color:#8a5a00;background:#fff4d6;border-color:#f0dca0}',
        '.ksg-resolved-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 18px}',
        '.ksg-resolved-row{display:flex;flex-direction:column;gap:2px;min-width:0}',
        '.ksg-resolved-label{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b7280)}',
        '.ksg-resolved-value{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.5;word-break:break-all}',
        '.ksg-note{font-size:12.5px;color:var(--dsw-alias-label-secondary,#6b7280);line-height:1.5}',
        '@media (max-width:720px){.ksg-grid,.ksg-resolved-grid{grid-template-columns:1fr}.ksg-header{flex-direction:column;align-items:stretch}.ksg-header-side{width:100%;justify-content:space-between}.ksg-emblem{width:54px;height:54px}.ksg-header-embedded .ksg-emblem{width:40px;height:40px}.ksg-header-embedded .ksg-title{font-size:17px}.ksg-actions{flex:1}.ksg-btn{flex:1}}'
      ].join('')
      if (document.head) document.head.appendChild(style)
      else if (document.body) document.body.appendChild(style)
      return style
    }

    function apply(ctx) {
      var Section = makeSection(ctx)
      try {
        ctx.effect(function () {
          return ctx.locale.register('sandbox-gate', {
            zh: { title: '沙箱校验', settings: '沙箱校验' },
            en: { title: 'Sandbox Gate', settings: 'Sandbox Gate' }
          })
        }, 'sandbox-gate: dictionaries')
      } catch (error) {
        if (typeof console !== 'undefined') console.warn('[sandbox-gate] 注册字典失败', error)
      }

      try {
        var styleEl = mountStyle()
        if (styleEl && typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
            }
          })
        }
      } catch (error) {
        if (typeof console !== 'undefined') console.warn('[sandbox-gate] 挂载设置页样式失败', error)
      }

      ctx.slots.inject('settings.section', function () {
        try {
          return ctx.slots.register({
            name: 'settings.section',
            id: SECTION_ID,
            order: 130,
            locale: 'sandbox-gate',
            label: function () { return '沙箱校验' }
          }, Section)
        } catch (error) {
          if (typeof console !== 'undefined') console.warn('[sandbox-gate] 注册设置页失败', error)
          return function () {}
        }
      })

      ctx.slots.inject('settings.section.icon', function () {
        try {
          return ctx.slots.register({
            name: 'settings.section.icon',
            id: SECTION_ID,
            order: 130,
            label: function () { return '沙箱校验' }
          }, SigilMark)
        } catch (error) {
          if (typeof console !== 'undefined') console.warn('[sandbox-gate] 注册设置图标失败', error)
          return function () {}
        }
      })

      ctx.slots.inject('plugins.bundle.settings', function () {
        try {
          return ctx.slots.register({
            name: 'plugins.bundle.settings',
            id: 'sandbox-gate-bundle-settings',
            order: 130
          }, Section)
        } catch (error) {
          if (typeof console !== 'undefined') console.warn('[sandbox-gate] 注册插件详情设置失败', error)
          return function () {}
        }
      })
    }

    var inject = ['slots', 'locale', 'configForms']
    exports.apply = apply
    exports.inject = inject
    return module.exports
  }
})
