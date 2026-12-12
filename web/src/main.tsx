import { Match, Switch } from "solid-js"
import { render } from "solid-js/web"
import "./app.css"
import "./modules/index"
import { EditorScreen } from "./editor/Editor"
import { Projects } from "./Projects"
import { path } from "./router"

function App() {
  const editorId = () => /^\/p\/([^/]+)/.exec(path())?.[1]
  return (
    <Switch fallback={<Projects />}>
      <Match when={editorId()} keyed>
        {(id) => <EditorScreen id={decodeURIComponent(id)} />}
      </Match>
    </Switch>
  )
}

render(() => <App />, document.getElementById("app")!)