import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { requestPersistentStorage } from './photos/photoStore.js'

// Photos make Setu's storage large; ask the browser not to evict it under
// pressure. Best effort, and never in the way of starting.
void requestPersistentStorage()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
