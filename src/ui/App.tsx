import { useRef, useState } from 'react'
import { AnswerTable, Headline, Rows } from './Answer.tsx'
import { Builder, Examples } from './Builder.tsx'
import { Diagram } from './Diagram.tsx'
import { ModelFile } from './ModelFile.tsx'
import { useWorkspace, type Workspace } from './useWorkspace.ts'
import { brokenPromise } from './words.ts'
import { Sql, Working } from './Working.tsx'

export function App() {
  const work = useWorkspace()
  const [over, setOver] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const { result, sample, loaded, checked } = work
  const { model } = loaded
  return (
    <div
      className={over ? 'page over' : 'page'}
      onDragOver={(e) => {
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        void work.openFiles([...e.dataTransfer.files])
      }}
    >
      <header>
        <h1>Count Once</h1>
        <p>A join can count the same row twice. Ask a question and see the right total next to the one an ordinary join gives.</p>
        <a href="https://github.com/J0yprajwith/count-once">Source on GitHub</a>
      </header>

      <Source work={work} />
      {sample && <Examples {...work} />}

      <main>
        <aside>
          <button type="button" className="change" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
            {choosing ? 'Hide the choices' : 'Ask something else'}
          </button>
          {model ? <Builder model={model} {...work} /> : <p>Fix the model file first, then you can ask questions.</p>}
        </aside>
        <div className="result" aria-busy={work.busy}>
          <Notices work={work} />
          {model && result && (
            <>
              {(result.answer || result.refusal || work.missing.length > 0) && <Headline result={result} />}
              <AnswerTable result={result} />
              <Rows recounts={result.recounts} />
              {result.plan && <Working plan={result.plan} recounts={result.recounts} />}
              <Sql result={result} />
            </>
          )}
          {model && <Diagram model={model} result={result} />}
          {checked && checked.broken.length === 0 && (
            <p className="quiet">The model’s claims about unique keys were checked against the data, and they all hold.</p>
          )}
          <ModelFile {...work} />
        </div>
      </main>
      <footer>
        <p>
          Your files are read in this browser and aren’t sent anywhere. Count Once follows the draft Apache Ossie standard, version 0.3.0.dev0. It is an independent project and isn’t part of the Apache Software Foundation.
        </p>
      </footer>
    </div>
  )
}

function Source({ work }: { work: Workspace }) {
  const input = useRef<HTMLInputElement>(null)
  const { sample, starting } = work
  return (
    <div className="source" role="region" aria-label="Data">
      <p>{sample ? 'You’re looking at a made-up bookshop.' : 'You’re looking at your own files.'}</p>
      <button type="button" disabled={starting} onClick={() => input.current!.click()}>
        {sample ? 'Use your own files' : 'Add files'}
      </button>
      {!sample && (
        <button type="button" onClick={work.openSample}>
          Back to the bookshop
        </button>
      )}
      {sample && (
        <label className="mistake">
          <input type="checkbox" checked={work.duplicate} onChange={(e) => work.setDuplicate(e.target.checked)} />
          Add a data mistake: import one customer twice
        </label>
      )}
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept=".csv,.tsv,.parquet,.json,.yaml,.yml"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ''
          if (files.length) void work.openFiles(files)
        }}
      />
    </div>
  )
}

function Notices({ work }: { work: Workspace }) {
  const { failure, starting, progress, problem, missing, unused, checked, sample, busy } = work
  return (
    <>
      {failure && (
        <div className="notice bad" role="alert">
          <p>The database didn’t start, so there are no answers, only SQL. {failure}</p>
          <button type="button" onClick={work.retry}>
            Try again
          </button>
        </div>
      )}
      {starting && (
        <div className="notice" role="status">
          <p>Starting the database. The first time, this downloads a few megabytes.</p>
          <progress value={progress || undefined} />
        </div>
      )}
      {problem && (
        <div className="notice bad" role="alert">
          <p>{problem}</p>
        </div>
      )}
      {missing.length > 0 && (
        <div className="notice">
          <p>
            The model needs {missing.length === 1 ? 'a file' : 'files'} for {new Intl.ListFormat('en').format(missing)}. Name each one after its table, such as {missing[0].split('.').at(-1)}.csv, and add {missing.length === 1 ? 'it' : 'them'}.
          </p>
        </div>
      )}
      {unused.length > 0 && (
        <div className="notice">
          <p>The model doesn’t use {new Intl.ListFormat('en').format(unused)}. To ask about {unused.length === 1 ? 'it' : 'them'}, add {unused.length === 1 ? 'a dataset' : 'datasets'} to the model file.</p>
        </div>
      )}
      {!sample && !missing.length && !busy && work.modelText.startsWith('# Count Once wrote this') && (
        <div className="notice">
          <p>You didn’t add a model, so Count Once guessed one from your columns. Check how the tables connect before you trust a total.</p>
        </div>
      )}
      {!!checked?.broken.length && (
        <div className="notice bad">
          {checked.broken.filter((b, i, all) => all.findIndex((o) => o.dataset === b.dataset && o.fields.every((f, n) => f === b.fields[n])) === i).map((b, i) => (
            <p key={i}>{brokenPromise(b)}</p>
          ))}
          <p>Count Once removes the repeats, so a row still counts once in each group.</p>
        </div>
      )}
    </>
  )
}
