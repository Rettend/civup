import brand from '../../../../../config/brand.json'

export function AppRouteFallback() {
  return (
    <main class="text-fg font-sans bg-bg flex min-h-screen items-center justify-center">
      <div class="text-center">
        <div class="text-2xl text-accent font-bold mb-2">{brand.name}</div>
        <div class="text-sm text-fg-muted">Loading...</div>
      </div>
    </main>
  )
}
