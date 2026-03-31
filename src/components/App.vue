<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted, nextTick, watch } from 'vue'

// === Types ===
interface Timer { id: string; label: string; duration: number; remaining: number; running: boolean; intervalId: number | null; done: boolean }
interface Ingredient { name: string; localName: string; amount: number; unit: string; inPantry: boolean }
interface Step { text: string; timers: { label: string; seconds: number }[] }
interface RecipeVersion { version: number; name: string; servings: number; ingredients: Ingredient[]; steps: Step[]; notes: string; createdAt: string }
interface Recipe { id: number; name: string; input_type: string; versions: RecipeVersion[]; current_version: number; grocery_mode: boolean; created_at: string; updated_at: string; chat?: { id: number; role: string; content: string; version_created: number | null }[] }

// === State ===
const token = ref(localStorage.getItem('clym_token') || '')
const view = ref('home')
const viewStack = ref<string[]>([])
const loading = ref(false)
const toast = ref('')
let toastTimeout: number

// Auth
const authMode = ref<'login' | 'register'>('login')
const authUsername = ref('')
const authPassword = ref('')
const authError = ref('')

// Profile
const profile = reactive({ location: '', dietary: '', pantry: [] as string[], cookware: [] as string[], unit_system: 'metric', username: '' })
const profileNewItem = ref('')
const profileNewCookware = ref('')
const profilePhotoFiles = ref<File[]>([])
const parsedItems = ref<{ ingredients: string[]; cookware: string[] } | null>(null)

// Recipes
const recipes = ref<any[]>([])
const searchQuery = ref('')
const currentRecipe = ref<Recipe | null>(null)
const recipeTab = ref<'cooking' | 'grocery'>('cooking')
const currentServings = ref(4)
const checkedGroceries = reactive(new Set<string>())

// New recipe
const inputType = ref<'text' | 'audio' | 'url'>('text')
const inputText = ref('')
const inputUrl = ref('')
const inputAudioData = ref('')
const inputAudioFormat = ref('webm')
const groceryMode = ref(true)
const audioRecording = ref(false)
let mediaRecorder: MediaRecorder | null = null
let audioChunks: Blob[] = []

// Chat
const chatInput = ref('')
const chatLoading = ref(false)

// Timers (global)
const timers = ref<Timer[]>([])
const timerDrawerOpen = ref(false)

// === Computed ===
const activeTimerCount = computed(() => timers.value.filter(t => t.running).length)
const filteredRecipes = computed(() => {
  if (!searchQuery.value) return recipes.value
  const q = searchQuery.value.toLowerCase()
  return recipes.value.filter((r: any) => r.name?.toLowerCase().includes(q))
})
const currentVersion = computed<RecipeVersion | null>(() => {
  if (!currentRecipe.value) return null
  return currentRecipe.value.versions[currentRecipe.value.current_version] || null
})
const baseServings = computed(() => currentVersion.value?.servings || 4)
const groceryList = computed(() => {
  if (!currentVersion.value) return []
  return currentVersion.value.ingredients.filter(i => !i.inPantry)
})
const unitSystem = computed(() => profile.unit_system || 'metric')

// === Helpers ===
function showToast(msg: string) {
  toast.value = msg
  clearTimeout(toastTimeout)
  toastTimeout = window.setTimeout(() => { toast.value = '' }, 3000)
}

async function api(path: string, opts: RequestInit = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(opts.headers as Record<string, string> || {}) }
  if (token.value) headers['Authorization'] = `Bearer ${token.value}`
  const res = await fetch(`/api/${path}`, { ...opts, headers })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`)
  return data
}

function navigate(v: string) {
  viewStack.value.push(view.value)
  view.value = v
}

function goBack() {
  view.value = viewStack.value.pop() || 'home'
}

function timeAgo(date: string) {
  const s = Math.floor((Date.now() - new Date(date).getTime()) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return Math.floor(s / 60) + 'm ago'
  if (s < 86400) return Math.floor(s / 3600) + 'h ago'
  return Math.floor(s / 86400) + 'd ago'
}

function formatTime(sec: number) {
  const m = Math.floor(sec / 60)
  const ss = sec % 60
  return `${m}:${ss.toString().padStart(2, '0')}`
}

function roundAmount(n: number) {
  if (n >= 100) return Math.round(n)
  if (n >= 10) return Math.round(n * 10) / 10
  return Math.round(n * 100) / 100
}

const CONVERSIONS: Record<string, { unit: string; factor: number }> = {
  g: { unit: 'oz', factor: 1 / 28.35 },
  kg: { unit: 'lb', factor: 2.205 },
  ml: { unit: 'fl oz', factor: 1 / 29.57 },
  l: { unit: 'cups', factor: 4.227 },
  cm: { unit: 'in', factor: 1 / 2.54 },
}

function displayAmount(amount: number, unit: string) {
  const scale = currentServings.value / baseServings.value
  let a = amount * scale
  let u = unit
  if (unitSystem.value === 'imperial') {
    const conv = CONVERSIONS[u.toLowerCase()]
    if (conv) { a *= conv.factor; u = conv.unit }
  }
  return `${roundAmount(a)} ${u}`
}

// === Auth ===
async function login() {
  authError.value = ''
  loading.value = true
  try {
    const data = await api('auth/login', { method: 'POST', body: JSON.stringify({ username: authUsername.value, password: authPassword.value }) })
    token.value = data.token
    localStorage.setItem('clym_token', data.token)
    authUsername.value = ''
    authPassword.value = ''
    await loadProfile()
    await loadRecipes()
  } catch (e: any) { authError.value = e.message }
  finally { loading.value = false }
}

async function register() {
  authError.value = ''
  loading.value = true
  try {
    const data = await api('auth/register', { method: 'POST', body: JSON.stringify({ username: authUsername.value, password: authPassword.value }) })
    token.value = data.token
    localStorage.setItem('clym_token', data.token)
    authUsername.value = ''
    authPassword.value = ''
    await loadProfile()
    showToast('Account created! Set up your profile to get started.')
    navigate('profile')
  } catch (e: any) { authError.value = e.message }
  finally { loading.value = false }
}

function logout() {
  token.value = ''
  localStorage.removeItem('clym_token')
  view.value = 'home'
  viewStack.value = []
}

// === Profile ===
async function loadProfile() {
  try {
    const data = await api('profile')
    Object.assign(profile, data)
  } catch { /* noop on fail */ }
}

async function saveProfile() {
  loading.value = true
  try {
    await api('profile', { method: 'PUT', body: JSON.stringify({ location: profile.location, dietary: profile.dietary, pantry: profile.pantry, cookware: profile.cookware, unit_system: profile.unit_system }) })
    showToast('Profile saved')
  } catch (e: any) { showToast('Error: ' + e.message) }
  finally { loading.value = false }
}

function addPantryItem() {
  const item = profileNewItem.value.trim()
  if (item && !profile.pantry.includes(item)) { profile.pantry.push(item); profileNewItem.value = '' }
}

function removePantryItem(i: number) { profile.pantry.splice(i, 1) }

function addCookwareItem() {
  const item = profileNewCookware.value.trim()
  if (item && !profile.cookware.includes(item)) { profile.cookware.push(item); profileNewCookware.value = '' }
}

function removeCookwareItem(i: number) { profile.cookware.splice(i, 1) }

async function parsePhotos() {
  if (!profilePhotoFiles.value.length) return
  loading.value = true
  try {
    const photos: string[] = []
    for (const f of profilePhotoFiles.value.slice(0, 4)) {
      const b64 = await fileToBase64(f)
      photos.push(b64)
    }
    const data = await api('profile/pantry/parse', { method: 'POST', body: JSON.stringify({ photos }) })
    parsedItems.value = data
  } catch (e: any) { showToast('Error: ' + e.message) }
  finally { loading.value = false }
}

async function parseText() {
  if (!profileNewItem.value.trim()) return
  loading.value = true
  try {
    const data = await api('profile/pantry/parse', { method: 'POST', body: JSON.stringify({ text: profileNewItem.value }) })
    parsedItems.value = data
    profileNewItem.value = ''
  } catch (e: any) { showToast('Error: ' + e.message) }
  finally { loading.value = false }
}

function confirmParsedItems() {
  if (!parsedItems.value) return
  for (const item of parsedItems.value.ingredients) {
    if (!profile.pantry.includes(item)) profile.pantry.push(item)
  }
  for (const item of parsedItems.value.cookware) {
    if (!profile.cookware.includes(item)) profile.cookware.push(item)
  }
  parsedItems.value = null
  profilePhotoFiles.value = []
  showToast('Items added')
}

function dismissParsedItems() { parsedItems.value = null; profilePhotoFiles.value = [] }

function removeParsedIngredient(i: number) { parsedItems.value!.ingredients.splice(i, 1) }
function removeParsedCookware(i: number) { parsedItems.value!.cookware.splice(i, 1) }

function handlePhotoSelect(e: Event) {
  const files = (e.target as HTMLInputElement).files
  if (files) profilePhotoFiles.value = Array.from(files).slice(0, 4)
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

// === Recipes ===
async function loadRecipes() {
  try { recipes.value = await api('recipes') } catch { /* noop */ }
}

async function openRecipe(id: number) {
  loading.value = true
  try {
    currentRecipe.value = await api(`recipes/${id}`)
    currentServings.value = currentVersion.value?.servings || 4
    checkedGroceries.clear()
    recipeTab.value = 'cooking'
    navigate('recipe')
  } catch (e: any) { showToast('Error: ' + e.message) }
  finally { loading.value = false }
}

async function createRecipe() {
  loading.value = true
  try {
    let content = ''
    let type = inputType.value
    const body: any = { type, groceryMode: groceryMode.value }
    if (type === 'text') {
      if (!inputText.value.trim()) { showToast('Enter a recipe'); loading.value = false; return }
      body.content = inputText.value
    } else if (type === 'url') {
      if (!inputUrl.value.trim()) { showToast('Enter a URL'); loading.value = false; return }
      body.content = inputUrl.value
    } else if (type === 'audio') {
      if (!inputAudioData.value) { showToast('Record or upload audio'); loading.value = false; return }
      body.content = inputAudioData.value
      body.format = inputAudioFormat.value
    }
    const recipe = await api('recipes', { method: 'POST', body: JSON.stringify(body) })
    inputText.value = ''
    inputUrl.value = ''
    inputAudioData.value = ''
    currentRecipe.value = recipe
    currentServings.value = recipe.versions?.[0]?.servings || 4
    checkedGroceries.clear()
    recipeTab.value = 'cooking'
    await loadRecipes()
    view.value = 'recipe'
    viewStack.value = ['home']
    showToast('Recipe created!')
  } catch (e: any) { showToast('Error: ' + e.message) }
  finally { loading.value = false }
}

async function deleteRecipe(id: number) {
  if (!confirm('Delete this recipe?')) return
  try {
    await api(`recipes/${id}`, { method: 'DELETE' })
    await loadRecipes()
    if (currentRecipe.value?.id === id) { currentRecipe.value = null; goBack() }
    showToast('Deleted')
  } catch (e: any) { showToast('Error: ' + e.message) }
}

async function revertVersion(ver: number) {
  if (!currentRecipe.value) return
  try {
    await api(`recipes/${currentRecipe.value.id}/revert/${ver}`, { method: 'POST' })
    currentRecipe.value.current_version = ver
    currentServings.value = currentVersion.value?.servings || 4
    showToast(`Reverted to v${ver}`)
  } catch (e: any) { showToast('Error: ' + e.message) }
}

async function relocalize() {
  if (!currentRecipe.value) return
  loading.value = true
  try {
    const newRecipe = await api(`recipes/${currentRecipe.value.id}/relocalize`, { method: 'POST' })
    await loadRecipes()
    currentRecipe.value = newRecipe
    currentServings.value = newRecipe.versions?.[0]?.servings || 4
    showToast('Re-localized!')
  } catch (e: any) { showToast('Error: ' + e.message) }
  finally { loading.value = false }
}

function toggleGroceryCheck(name: string) {
  if (checkedGroceries.has(name)) checkedGroceries.delete(name)
  else checkedGroceries.add(name)
}

// === Audio ===
async function startRecording() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' })
    audioChunks = []
    mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunks.push(e.data) }
    mediaRecorder.onstop = async () => {
      const blob = new Blob(audioChunks, { type: 'audio/webm' })
      const b64 = await blobToBase64(blob)
      inputAudioData.value = b64.split(',')[1] || b64
      inputAudioFormat.value = 'webm'
      stream.getTracks().forEach(t => t.stop())
    }
    mediaRecorder.start()
    audioRecording.value = true
  } catch { showToast('Microphone access denied') }
}

function stopRecording() {
  mediaRecorder?.stop()
  audioRecording.value = false
}

async function handleAudioFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (!file) return
  const b64 = await blobToBase64(file)
  inputAudioData.value = b64.split(',')[1] || b64
  const ext = file.name.split('.').pop() || 'webm'
  inputAudioFormat.value = ext === 'mp3' ? 'mp3' : ext === 'wav' ? 'wav' : ext === 'ogg' ? 'ogg' : 'webm'
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}

// === Chat ===
async function sendChat() {
  if (!chatInput.value.trim() || !currentRecipe.value) return
  chatLoading.value = true
  const msg = chatInput.value
  chatInput.value = ''
  try {
    await api(`recipes/${currentRecipe.value.id}/chat`, { method: 'POST', body: JSON.stringify({ message: msg }) })
    currentRecipe.value = await api(`recipes/${currentRecipe.value.id}`)
    currentServings.value = currentVersion.value?.servings || currentServings.value
    showToast('Recipe updated')
  } catch (e: any) { showToast('Error: ' + e.message) }
  finally { chatLoading.value = false }
}

// === Timers ===
function addTimer(label: string, seconds: number) {
  const id = label + '_' + Date.now()
  timers.value.push({ id, label, duration: seconds, remaining: seconds, running: false, intervalId: null, done: false })
}

function startTimer(id: string) {
  const t = timers.value.find(x => x.id === id)
  if (!t || t.running || t.done) return
  t.running = true
  t.intervalId = window.setInterval(() => {
    t.remaining--
    if (t.remaining <= 0) {
      t.remaining = 0
      t.running = false
      t.done = true
      if (t.intervalId) clearInterval(t.intervalId)
      t.intervalId = null
      alertBeep()
      showToast(`Timer done: ${t.label}`)
    }
  }, 1000)
}

function pauseTimer(id: string) {
  const t = timers.value.find(x => x.id === id)
  if (!t || !t.running) return
  t.running = false
  if (t.intervalId) clearInterval(t.intervalId)
  t.intervalId = null
}

function resetTimer(id: string) {
  const t = timers.value.find(x => x.id === id)
  if (!t) return
  pauseTimer(id)
  t.remaining = t.duration
  t.done = false
}

function removeTimer(id: string) {
  pauseTimer(id)
  timers.value = timers.value.filter(x => x.id !== id)
}

function handleStepTimer(label: string, seconds: number) {
  const existing = timers.value.find(t => t.label === label && t.duration === seconds)
  if (existing) {
    timerDrawerOpen.value = true
    return
  }
  addTimer(label, seconds)
  startTimer(timers.value[timers.value.length - 1]!.id)
  if (timers.value.length > 1) timerDrawerOpen.value = true
}

function alertBeep() {
  try {
    const ctx = new AudioContext()
    for (let i = 0; i < 3; i++) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = 880
      gain.gain.value = 0.3
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(ctx.currentTime + i * 0.3)
      osc.stop(ctx.currentTime + i * 0.3 + 0.15)
    }
  } catch { /* no audio support */ }
}

// === Lifecycle ===
onMounted(async () => {
  if (token.value) {
    try {
      await loadProfile()
      await loadRecipes()
    } catch {
      token.value = ''
      localStorage.removeItem('clym_token')
    }
  }
})

onUnmounted(() => {
  timers.value.forEach(t => { if (t.intervalId) clearInterval(t.intervalId) })
})
</script>

<template>
  <!-- Toast -->
  <div v-if="toast" class="fixed top-4 left-1/2 -translate-x-1/2 z-[60] bg-stone-800 text-white px-4 py-2 rounded-lg shadow-lg text-sm max-w-xs text-center transition-opacity">{{ toast }}</div>

  <!-- Timer floating indicator -->
  <button v-if="activeTimerCount > 0 && !timerDrawerOpen && token"
    @click="timerDrawerOpen = true"
    class="fixed bottom-20 right-4 z-40 bg-amber-600 text-white px-3 py-2 rounded-full shadow-lg text-sm font-medium flex items-center gap-1.5 animate-pulse">
    <span class="w-2 h-2 bg-white rounded-full"></span>
    {{ activeTimerCount }} timer{{ activeTimerCount !== 1 ? 's' : '' }}
  </button>

  <!-- Timer drawer -->
  <div v-if="timerDrawerOpen" class="fixed inset-x-0 bottom-0 z-50 bg-white border-t-2 border-amber-600 rounded-t-2xl shadow-2xl max-h-[60vh] overflow-y-auto">
    <div class="flex justify-between items-center p-4 border-b border-stone-100 sticky top-0 bg-white">
      <h3 class="font-bold text-lg">Timers</h3>
      <button @click="timerDrawerOpen = false" class="text-stone-400 text-xl leading-none">&times;</button>
    </div>
    <div v-if="timers.length === 0" class="p-8 text-center text-stone-400">No timers</div>
    <div v-for="t in timers" :key="t.id" class="flex items-center gap-3 p-3 border-b border-stone-50">
      <div class="flex-1 min-w-0">
        <div class="font-medium text-sm truncate">{{ t.label }}</div>
        <div :class="t.done ? 'text-green-600' : t.running ? 'text-amber-600' : 'text-stone-500'" class="text-2xl font-mono tabular-nums">
          {{ t.done ? 'Done!' : formatTime(t.remaining) }}
        </div>
      </div>
      <div class="flex gap-1.5">
        <button v-if="!t.running && !t.done" @click="startTimer(t.id)" class="bg-green-500 text-white rounded-lg px-3 py-1.5 text-xs">Start</button>
        <button v-if="t.running" @click="pauseTimer(t.id)" class="bg-amber-500 text-white rounded-lg px-3 py-1.5 text-xs">Pause</button>
        <button @click="resetTimer(t.id)" class="bg-stone-200 text-stone-700 rounded-lg px-3 py-1.5 text-xs">Reset</button>
        <button @click="removeTimer(t.id)" class="text-stone-400 text-xs px-1">&times;</button>
      </div>
    </div>
  </div>

  <!-- AUTH SCREEN -->
  <div v-if="!token" class="min-h-screen flex items-center justify-center p-4 bg-gradient-to-b from-amber-50 to-stone-50">
    <div class="w-full max-w-sm">
      <div class="text-center mb-8">
        <div class="text-5xl mb-3">🍲</div>
        <h1 class="text-2xl font-bold text-stone-800">Cook Like Your Mom</h1>
        <p class="text-stone-500 text-sm mt-1">Recipes from home, adapted for where you are</p>
      </div>
      <div class="bg-white rounded-2xl shadow-sm p-6">
        <div class="flex mb-5 border-b border-stone-100">
          <button @click="authMode = 'login'" :class="authMode === 'login' ? 'border-amber-600 text-amber-700 font-semibold' : 'border-transparent text-stone-400'" class="flex-1 pb-2 border-b-2 text-sm transition-colors">Sign In</button>
          <button @click="authMode = 'register'" :class="authMode === 'register' ? 'border-amber-600 text-amber-700 font-semibold' : 'border-transparent text-stone-400'" class="flex-1 pb-2 border-b-2 text-sm transition-colors">Sign Up</button>
        </div>
        <form @submit.prevent="authMode === 'login' ? login() : register()">
          <input v-model="authUsername" type="text" placeholder="Username" autocomplete="username" class="w-full border border-stone-200 rounded-xl px-4 py-3 mb-3 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/40 focus:border-amber-500" required />
          <input v-model="authPassword" type="password" placeholder="Password" autocomplete="current-password" class="w-full border border-stone-200 rounded-xl px-4 py-3 mb-4 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/40 focus:border-amber-500" required />
          <button type="submit" :disabled="loading" class="w-full bg-amber-600 text-white rounded-xl py-3 text-sm font-semibold hover:bg-amber-700 disabled:opacity-50 transition-colors">
            {{ loading ? 'Please wait...' : (authMode === 'login' ? 'Sign In' : 'Create Account') }}
          </button>
        </form>
        <p v-if="authError" class="text-red-500 text-xs mt-3 text-center">{{ authError }}</p>
      </div>
    </div>
  </div>

  <!-- MAIN APP -->
  <div v-else class="min-h-screen flex flex-col pb-16 bg-stone-50">
    <!-- Top bar -->
    <header class="sticky top-0 bg-white/95 backdrop-blur-sm border-b border-stone-200 z-30">
      <div class="max-w-2xl mx-auto flex items-center gap-3 px-4 py-3">
        <button v-if="view !== 'home'" @click="goBack" class="text-stone-500 text-sm shrink-0">&larr; Back</button>
        <span v-else class="font-bold text-base shrink-0">🍲 Cook Like Your Mom</span>
        <span class="flex-1"></span>
        <span v-if="profile.location" class="text-xs text-stone-400 truncate max-w-[120px]">📍 {{ profile.location }}</span>
        <button @click="logout" class="text-xs text-stone-400 shrink-0 hover:text-stone-600">Logout</button>
      </div>
    </header>

    <!-- Content -->
    <main class="flex-1 max-w-2xl mx-auto w-full p-4">

      <!-- HOME -->
      <template v-if="view === 'home'">
        <input v-model="searchQuery" placeholder="Search recipes..." class="w-full border border-stone-200 rounded-xl px-4 py-3 mb-4 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-amber-500/40" />
        <div v-if="filteredRecipes.length === 0" class="text-center py-16 text-stone-400">
          <div class="text-5xl mb-3">🍳</div>
          <p class="text-sm">No recipes yet</p>
          <button @click="navigate('new')" class="mt-3 text-amber-600 text-sm font-medium">Add your first recipe</button>
        </div>
        <div v-for="r in filteredRecipes" :key="r.id" class="bg-white rounded-xl p-4 mb-2.5 shadow-sm cursor-pointer hover:shadow-md transition-shadow border border-stone-100" @click="openRecipe(r.id)">
          <div class="flex justify-between items-start">
            <h3 class="font-semibold text-sm">{{ r.name }}</h3>
            <button @click.stop="deleteRecipe(r.id)" class="text-stone-300 hover:text-red-500 text-xs ml-2">&times;</button>
          </div>
          <div class="text-xs text-stone-400 flex gap-2 mt-1">
            <span>{{ r.servings || '?' }} servings</span>
            <span class="capitalize">{{ r.input_type }}</span>
            <span>{{ timeAgo(r.created_at) }}</span>
          </div>
        </div>
      </template>

      <!-- PROFILE -->
      <template v-if="view === 'profile'">
        <h2 class="text-lg font-bold mb-4">Profile</h2>
        <div class="space-y-5">
          <!-- Location -->
          <div class="bg-white rounded-xl p-4 border border-stone-100">
            <label class="text-xs font-semibold text-stone-500 uppercase tracking-wide">Location</label>
            <input v-model="profile.location" placeholder="e.g. Bangkok, Thailand" class="w-full border border-stone-200 rounded-lg px-3 py-2.5 mt-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/40" />
          </div>

          <!-- Dietary -->
          <div class="bg-white rounded-xl p-4 border border-stone-100">
            <label class="text-xs font-semibold text-stone-500 uppercase tracking-wide">Dietary Restrictions</label>
            <textarea v-model="profile.dietary" placeholder="e.g. no sugar, vegetarian, nut allergy" rows="2" class="w-full border border-stone-200 rounded-lg px-3 py-2.5 mt-1.5 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-amber-500/40"></textarea>
          </div>

          <!-- Unit system -->
          <div class="bg-white rounded-xl p-4 border border-stone-100">
            <label class="text-xs font-semibold text-stone-500 uppercase tracking-wide">Unit System</label>
            <div class="flex gap-2 mt-1.5">
              <button @click="profile.unit_system = 'metric'" :class="profile.unit_system === 'metric' ? 'bg-amber-600 text-white' : 'bg-stone-100 text-stone-600'" class="flex-1 py-2 rounded-lg text-sm font-medium transition-colors">Metric</button>
              <button @click="profile.unit_system = 'imperial'" :class="profile.unit_system === 'imperial' ? 'bg-amber-600 text-white' : 'bg-stone-100 text-stone-600'" class="flex-1 py-2 rounded-lg text-sm font-medium transition-colors">Imperial</button>
            </div>
          </div>

          <!-- Pantry -->
          <div class="bg-white rounded-xl p-4 border border-stone-100">
            <label class="text-xs font-semibold text-stone-500 uppercase tracking-wide">Pantry (Ingredients)</label>
            <div class="flex flex-wrap gap-1.5 mt-2 min-h-[32px]">
              <span v-for="(item, i) in profile.pantry" :key="i" class="bg-amber-50 text-amber-800 rounded-full px-2.5 py-1 text-xs flex items-center gap-1">
                {{ item }}
                <button @click="removePantryItem(i)" class="text-amber-400 hover:text-red-500">&times;</button>
              </span>
              <span v-if="!profile.pantry.length" class="text-stone-300 text-xs py-1">No items</span>
            </div>
            <div class="flex gap-2 mt-3">
              <input v-model="profileNewItem" @keydown.enter.prevent="addPantryItem()" placeholder="Add item..." class="flex-1 border border-stone-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/40" />
              <button @click="addPantryItem()" class="bg-stone-100 text-stone-600 rounded-lg px-3 py-2 text-sm hover:bg-stone-200">Add</button>
            </div>
            <div class="flex gap-2 mt-2">
              <button @click="parseText()" :disabled="!profileNewItem.trim() || loading" class="text-xs text-amber-600 hover:underline disabled:opacity-50">Parse with AI</button>
              <span class="text-stone-300 text-xs">|</span>
              <label class="text-xs text-amber-600 hover:underline cursor-pointer">
                Upload photos
                <input type="file" accept="image/*" multiple @change="handlePhotoSelect" class="hidden" />
              </label>
              <button v-if="profilePhotoFiles.length" @click="parsePhotos()" :disabled="loading" class="text-xs bg-amber-600 text-white rounded px-2 py-0.5 disabled:opacity-50">
                Scan {{ profilePhotoFiles.length }} photo{{ profilePhotoFiles.length > 1 ? 's' : '' }}
              </button>
            </div>
          </div>

          <!-- Parsed items confirmation -->
          <div v-if="parsedItems" class="bg-amber-50 rounded-xl p-4 border border-amber-200">
            <p class="text-sm font-semibold text-amber-800 mb-2">Items found (review before adding):</p>
            <div v-if="parsedItems.ingredients.length" class="mb-2">
              <p class="text-xs text-stone-500 mb-1">Ingredients:</p>
              <div class="flex flex-wrap gap-1">
                <span v-for="(item, i) in parsedItems.ingredients" :key="'pi'+i" class="bg-white rounded-full px-2.5 py-1 text-xs flex items-center gap-1 border border-amber-200">
                  {{ item }} <button @click="removeParsedIngredient(i)" class="text-stone-400 hover:text-red-500">&times;</button>
                </span>
              </div>
            </div>
            <div v-if="parsedItems.cookware.length" class="mb-2">
              <p class="text-xs text-stone-500 mb-1">Cookware:</p>
              <div class="flex flex-wrap gap-1">
                <span v-for="(item, i) in parsedItems.cookware" :key="'pc'+i" class="bg-white rounded-full px-2.5 py-1 text-xs flex items-center gap-1 border border-amber-200">
                  {{ item }} <button @click="removeParsedCookware(i)" class="text-stone-400 hover:text-red-500">&times;</button>
                </span>
              </div>
            </div>
            <div class="flex gap-2 mt-3">
              <button @click="confirmParsedItems()" class="bg-amber-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Confirm &amp; Add</button>
              <button @click="dismissParsedItems()" class="bg-white text-stone-600 rounded-lg px-4 py-2 text-sm border border-stone-200">Cancel</button>
            </div>
          </div>

          <!-- Cookware -->
          <div class="bg-white rounded-xl p-4 border border-stone-100">
            <label class="text-xs font-semibold text-stone-500 uppercase tracking-wide">Cookware</label>
            <div class="flex flex-wrap gap-1.5 mt-2 min-h-[32px]">
              <span v-for="(item, i) in profile.cookware" :key="i" class="bg-stone-100 text-stone-700 rounded-full px-2.5 py-1 text-xs flex items-center gap-1">
                {{ item }}
                <button @click="removeCookwareItem(i)" class="text-stone-400 hover:text-red-500">&times;</button>
              </span>
              <span v-if="!profile.cookware.length" class="text-stone-300 text-xs py-1">No items</span>
            </div>
            <div class="flex gap-2 mt-3">
              <input v-model="profileNewCookware" @keydown.enter.prevent="addCookwareItem()" placeholder="e.g. wok, rice cooker" class="flex-1 border border-stone-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/40" />
              <button @click="addCookwareItem()" class="bg-stone-100 text-stone-600 rounded-lg px-3 py-2 text-sm hover:bg-stone-200">Add</button>
            </div>
          </div>

          <button @click="saveProfile()" :disabled="loading" class="w-full bg-amber-600 text-white rounded-xl py-3 font-semibold text-sm hover:bg-amber-700 disabled:opacity-50 transition-colors">
            {{ loading ? 'Saving...' : 'Save Profile' }}
          </button>
        </div>
      </template>

      <!-- NEW RECIPE -->
      <template v-if="view === 'new'">
        <h2 class="text-lg font-bold mb-4">New Recipe</h2>
        <div class="space-y-4">
          <!-- Input type tabs -->
          <div class="flex bg-white rounded-xl border border-stone-100 overflow-hidden">
            <button v-for="t in (['text', 'audio', 'url'] as const)" :key="t" @click="inputType = t"
              :class="inputType === t ? 'bg-amber-600 text-white' : 'text-stone-500 hover:bg-stone-50'"
              class="flex-1 py-2.5 text-sm font-medium transition-colors capitalize">{{ t === 'url' ? 'URL' : t }}</button>
          </div>

          <!-- Text input -->
          <div v-if="inputType === 'text'" class="bg-white rounded-xl p-4 border border-stone-100">
            <textarea v-model="inputText" rows="8" placeholder="Paste or type a recipe in any language. It can be informal, incomplete, or conversational..." class="w-full border border-stone-200 rounded-lg px-3 py-2.5 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-amber-500/40"></textarea>
          </div>

          <!-- Audio input -->
          <div v-if="inputType === 'audio'" class="bg-white rounded-xl p-4 border border-stone-100">
            <p class="text-sm text-stone-500 mb-3">Record or upload audio of someone describing a recipe. Messy, informal audio is fine.</p>
            <div class="flex gap-3 items-center mb-3">
              <button v-if="!audioRecording" @click="startRecording()" class="bg-red-500 text-white rounded-full w-12 h-12 flex items-center justify-center text-lg hover:bg-red-600">
                <span class="w-4 h-4 bg-white rounded-full"></span>
              </button>
              <button v-else @click="stopRecording()" class="bg-red-500 text-white rounded-full w-12 h-12 flex items-center justify-center animate-pulse">
                <span class="w-4 h-4 bg-white rounded-sm"></span>
              </button>
              <span class="text-sm text-stone-500">{{ audioRecording ? 'Recording... tap to stop' : 'Tap to record' }}</span>
            </div>
            <div class="relative">
              <label class="block border-2 border-dashed border-stone-200 rounded-lg p-4 text-center cursor-pointer hover:border-amber-400 transition-colors">
                <span class="text-sm text-stone-400">{{ inputAudioData ? 'Audio ready' : 'Or upload an audio file' }}</span>
                <input type="file" accept="audio/*" @change="handleAudioFile" class="hidden" />
              </label>
              <span v-if="inputAudioData" class="absolute top-2 right-2 text-green-500 text-xs font-medium">Ready</span>
            </div>
          </div>

          <!-- URL input -->
          <div v-if="inputType === 'url'" class="bg-white rounded-xl p-4 border border-stone-100">
            <input v-model="inputUrl" type="url" placeholder="https://example.com/recipe..." class="w-full border border-stone-200 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/40" />
          </div>

          <!-- Options -->
          <div class="bg-white rounded-xl p-4 border border-stone-100">
            <label class="flex items-center gap-3 cursor-pointer">
              <input v-model="groceryMode" type="checkbox" class="w-4 h-4 rounded border-stone-300 text-amber-600 focus:ring-amber-500" />
              <div>
                <span class="text-sm font-medium">Willing to do groceries</span>
                <p class="text-xs text-stone-400">{{ groceryMode ? 'Will suggest locally available ingredients' : 'Stick to what you have in your pantry' }}</p>
              </div>
            </label>
          </div>

          <button @click="createRecipe()" :disabled="loading" class="w-full bg-amber-600 text-white rounded-xl py-3 font-semibold text-sm hover:bg-amber-700 disabled:opacity-50 transition-colors">
            {{ loading ? 'Adapting recipe...' : 'Adapt Recipe' }}
          </button>
          <p v-if="loading" class="text-xs text-stone-400 text-center">This may take 10-30 seconds</p>
        </div>
      </template>

      <!-- RECIPE VIEW -->
      <template v-if="view === 'recipe' && currentRecipe && currentVersion">
        <div class="mb-4">
          <h2 class="text-xl font-bold">{{ currentVersion.name }}</h2>
          <div class="flex flex-wrap items-center gap-2 mt-2">
            <!-- Servings -->
            <div class="flex items-center gap-1 bg-white rounded-lg border border-stone-200 px-2 py-1">
              <button @click="currentServings = Math.max(1, currentServings - 1)" class="w-6 h-6 text-stone-500 hover:text-amber-600 text-lg leading-none">&minus;</button>
              <span class="text-sm font-medium w-8 text-center">{{ currentServings }}</span>
              <button @click="currentServings++" class="w-6 h-6 text-stone-500 hover:text-amber-600 text-lg leading-none">+</button>
              <span class="text-xs text-stone-400 ml-1">servings</span>
            </div>
            <!-- Unit toggle -->
            <button @click="profile.unit_system = unitSystem === 'metric' ? 'imperial' : 'metric'" class="bg-white border border-stone-200 rounded-lg px-3 py-1.5 text-xs font-medium text-stone-600 hover:bg-stone-50 capitalize">
              {{ unitSystem }}
            </button>
            <!-- Version -->
            <span v-if="currentRecipe.versions.length > 1" class="text-xs text-stone-400">
              v{{ currentRecipe.current_version }} of {{ currentRecipe.versions.length - 1 }}
            </span>
          </div>
        </div>

        <!-- Recipe/grocery tabs -->
        <div class="flex bg-white rounded-xl border border-stone-100 overflow-hidden mb-4">
          <button @click="recipeTab = 'cooking'" :class="recipeTab === 'cooking' ? 'bg-amber-600 text-white' : 'text-stone-500'" class="flex-1 py-2 text-sm font-medium transition-colors">Cooking</button>
          <button @click="recipeTab = 'grocery'" :class="recipeTab === 'grocery' ? 'bg-amber-600 text-white' : 'text-stone-500'" class="flex-1 py-2 text-sm font-medium transition-colors">
            Grocery List
            <span v-if="groceryList.length" class="ml-1 bg-white/20 rounded-full px-1.5 text-xs">{{ groceryList.length }}</span>
          </button>
        </div>

        <!-- Cooking tab -->
        <div v-if="recipeTab === 'cooking'" class="space-y-3">
          <!-- Ingredients -->
          <div class="bg-white rounded-xl p-4 border border-stone-100">
            <h3 class="text-xs font-semibold text-stone-500 uppercase tracking-wide mb-2">Ingredients</h3>
            <ul class="space-y-1.5">
              <li v-for="(ing, i) in currentVersion.ingredients" :key="i" class="flex justify-between text-sm">
                <span>
                  <span class="font-medium">{{ ing.name }}</span>
                  <span v-if="ing.localName && ing.localName !== ing.name" class="text-stone-400 ml-1">({{ ing.localName }})</span>
                </span>
                <span class="text-stone-500 shrink-0 ml-2">{{ displayAmount(ing.amount, ing.unit) }}</span>
              </li>
            </ul>
          </div>

          <!-- Steps -->
          <div class="bg-white rounded-xl p-4 border border-stone-100">
            <h3 class="text-xs font-semibold text-stone-500 uppercase tracking-wide mb-3">Steps</h3>
            <ol class="space-y-4">
              <li v-for="(step, i) in currentVersion.steps" :key="i" class="flex gap-3">
                <span class="bg-amber-100 text-amber-700 rounded-full w-6 h-6 flex items-center justify-center text-xs font-bold shrink-0 mt-0.5">{{ i + 1 }}</span>
                <div class="flex-1">
                  <p class="text-sm leading-relaxed">{{ step.text }}</p>
                  <div v-if="step.timers?.length" class="flex flex-wrap gap-2 mt-2">
                    <button v-for="(timer, ti) in step.timers" :key="ti"
                      @click="handleStepTimer(timer.label, timer.seconds)"
                      class="inline-flex items-center gap-1 bg-amber-50 text-amber-700 border border-amber-200 rounded-lg px-2.5 py-1 text-xs font-medium hover:bg-amber-100 transition-colors">
                      <span>&#9201;</span> {{ timer.label }} &middot; {{ formatTime(timer.seconds) }}
                    </button>
                  </div>
                </div>
              </li>
            </ol>
          </div>

          <!-- Notes -->
          <div v-if="currentVersion.notes" class="bg-amber-50 rounded-xl p-4 border border-amber-100">
            <p class="text-sm text-amber-800">{{ currentVersion.notes }}</p>
          </div>

          <!-- Version history -->
          <div v-if="currentRecipe.versions.length > 1" class="bg-white rounded-xl p-4 border border-stone-100">
            <h3 class="text-xs font-semibold text-stone-500 uppercase tracking-wide mb-2">Versions</h3>
            <div class="space-y-1">
              <button v-for="(v, i) in currentRecipe.versions" :key="i"
                @click="revertVersion(i)"
                :class="i === currentRecipe.current_version ? 'bg-amber-50 border-amber-200' : 'bg-stone-50 border-stone-100 hover:bg-stone-100'"
                class="w-full text-left px-3 py-2 rounded-lg border text-xs transition-colors">
                <span class="font-medium">v{{ i }}</span>
                <span class="text-stone-400 ml-2">{{ v.name }}</span>
                <span v-if="i === currentRecipe.current_version" class="text-amber-600 ml-1">(current)</span>
              </button>
            </div>
          </div>

          <!-- Actions -->
          <div class="flex gap-2">
            <button @click="navigate('chat')" class="flex-1 bg-white border border-stone-200 rounded-xl py-2.5 text-sm font-medium text-stone-700 hover:bg-stone-50">Chat / Tweak</button>
            <button @click="relocalize()" :disabled="loading" class="flex-1 bg-white border border-stone-200 rounded-xl py-2.5 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50">
              {{ loading ? 'Working...' : 'Re-localize' }}
            </button>
          </div>
        </div>

        <!-- Grocery tab -->
        <div v-if="recipeTab === 'grocery'" class="space-y-3">
          <div v-if="groceryList.length === 0" class="bg-white rounded-xl p-8 border border-stone-100 text-center text-stone-400 text-sm">
            Everything is in your pantry!
          </div>
          <div v-else class="bg-white rounded-xl border border-stone-100 divide-y divide-stone-50">
            <label v-for="(ing, i) in groceryList" :key="i" class="flex items-center gap-3 p-3 cursor-pointer hover:bg-stone-50">
              <input type="checkbox" :checked="checkedGroceries.has(ing.name)" @change="toggleGroceryCheck(ing.name)" class="w-4 h-4 rounded border-stone-300 text-amber-600 focus:ring-amber-500" />
              <div class="flex-1 min-w-0" :class="checkedGroceries.has(ing.name) ? 'line-through text-stone-400' : ''">
                <span class="text-sm font-medium">{{ ing.name }}</span>
                <span v-if="ing.localName && ing.localName !== ing.name" class="text-stone-400 text-xs ml-1">({{ ing.localName }})</span>
              </div>
              <span class="text-sm text-stone-500 shrink-0">{{ displayAmount(ing.amount, ing.unit) }}</span>
            </label>
          </div>
        </div>
      </template>

      <!-- CHAT -->
      <template v-if="view === 'chat' && currentRecipe">
        <h2 class="text-lg font-bold mb-4">Tweak: {{ currentVersion?.name }}</h2>
        <div class="space-y-3 mb-4">
          <div v-if="!currentRecipe.chat?.length" class="bg-stone-100 rounded-xl p-4 text-sm text-stone-500 text-center">
            Tell me what to change. I can modify ingredients, servings, techniques, flavor profile, or dietary adjustments.
          </div>
          <div v-for="msg in currentRecipe.chat" :key="msg.id"
            :class="msg.role === 'user' ? 'bg-amber-50 border-amber-100 ml-8' : 'bg-white border-stone-100 mr-8'"
            class="rounded-xl p-3 border text-sm">
            {{ msg.content }}
          </div>
          <div v-if="chatLoading" class="bg-white rounded-xl p-3 border border-stone-100 mr-8 text-sm text-stone-400 animate-pulse">Thinking...</div>
        </div>
        <form @submit.prevent="sendChat()" class="sticky bottom-16 bg-stone-50 pt-2 pb-2">
          <div class="flex gap-2">
            <input v-model="chatInput" :disabled="chatLoading" placeholder="e.g. Make it spicier, swap chicken for tofu..." class="flex-1 border border-stone-200 rounded-xl px-4 py-3 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-amber-500/40" />
            <button type="submit" :disabled="chatLoading || !chatInput.trim()" class="bg-amber-600 text-white rounded-xl px-4 py-3 text-sm font-medium hover:bg-amber-700 disabled:opacity-50 shrink-0">Send</button>
          </div>
        </form>
      </template>

      <!-- Loading overlay -->
      <div v-if="loading && (view === 'new' || view === 'recipe')" class="fixed inset-0 bg-black/20 flex items-center justify-center z-40">
        <div class="bg-white rounded-2xl p-8 shadow-xl text-center max-w-xs">
          <div class="text-4xl mb-3 animate-bounce">🍲</div>
          <p class="font-semibold text-sm">Adapting your recipe...</p>
          <p class="text-xs text-stone-400 mt-1">This may take a moment</p>
        </div>
      </div>
    </main>

    <!-- Bottom nav -->
    <nav class="fixed bottom-0 inset-x-0 bg-white border-t border-stone-200 z-30 safe-bottom">
      <div class="max-w-2xl mx-auto flex">
        <button @click="view = 'home'; viewStack = []" :class="view === 'home' ? 'text-amber-600' : 'text-stone-400'" class="flex-1 py-2.5 text-center hover:text-amber-600 transition-colors">
          <div class="text-lg leading-none mb-0.5">&#127968;</div>
          <div class="text-[10px] font-medium">Home</div>
        </button>
        <button @click="navigate('new')" :class="view === 'new' ? 'text-amber-600' : 'text-stone-400'" class="flex-1 py-2.5 text-center hover:text-amber-600 transition-colors">
          <div class="text-lg leading-none mb-0.5">&#10133;</div>
          <div class="text-[10px] font-medium">New Recipe</div>
        </button>
        <button @click="navigate('profile')" :class="view === 'profile' ? 'text-amber-600' : 'text-stone-400'" class="flex-1 py-2.5 text-center hover:text-amber-600 transition-colors">
          <div class="text-lg leading-none mb-0.5">&#128100;</div>
          <div class="text-[10px] font-medium">Profile</div>
        </button>
      </div>
    </nav>
  </div>
</template>
