import { useEffect, useRef, useState } from 'react'
import type { Workspace } from './useWorkspace.ts'
import { plural } from './words.ts'

/** The model as text, with what is wrong with it. */
export function ModelFile({ modelText, editModel, loaded, sample }: Pick<Workspace, 'modelText' | 'editModel' | 'loaded' | 'sample'>) {
  const [text, setText] = useState(modelText)
  const area = useRef<HTMLTextAreaElement>(null)
  const gutter = useRef<HTMLPreElement>(null)
  useEffect(() => setText(modelText), [modelText])
  useEffect(() => {
    if (text === modelText) return
    const timer = setTimeout(() => editModel(text), 500)
    return () => clearTimeout(timer)
  }, [text, modelText, editModel])

  const lines = text.split('\n')
  const goTo = (line: number) => {
    const start = lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0)
    area.current!.focus()
    area.current!.setSelectionRange(start, start + lines[line - 1].length)
    area.current!.scrollTop = (line - 4) * parseFloat(getComputedStyle(area.current!).lineHeight)
  }
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }))
    Object.assign(document.createElement('a'), { href: url, download: 'model.ossie.yaml' }).click()
    URL.revokeObjectURL(url)
  }
  const { problems } = loaded
  const errors = problems.filter((p) => p.severity === 'error').length
  return (
    <details className="file" open={errors > 0 || !sample}>
      <summary>
        <h3>The model file</h3>
        <span className="quiet">{errors ? plural(errors, 'mistake') : problems.length ? plural(problems.length, 'warning') : 'no mistakes'}</span>
      </summary>
      <p>
        This is an <a href="https://ossie.apache.org/">Apache Ossie</a> model: it says what the tables are, how they connect and what each total means. Change it and the answer follows.
      </p>
      {problems.length > 0 && (
        <ul className="problems">
          {problems.map((p, i) => (
            <li key={i} className={p.severity}>
              {p.line !== undefined && (
                <button type="button" onClick={() => goTo(p.line!)}>
                  Line {p.line}
                </button>
              )}{' '}
              {p.message}
            </li>
          ))}
        </ul>
      )}
      <div className="editor">
        <pre ref={gutter} aria-hidden="true">
          {lines.map((_, i) => i + 1).join('\n')}
        </pre>
        <textarea
          ref={area}
          aria-label="Model file"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onScroll={(e) => void (gutter.current!.scrollTop = e.currentTarget.scrollTop)}
          spellCheck={false}
          wrap="off"
          autoCapitalize="off"
        />
      </div>
      <button type="button" className="plain" onClick={download}>
        Download the model
      </button>
    </details>
  )
}
