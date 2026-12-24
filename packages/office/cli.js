#!/usr/bin/env node
// Standalone Office command-line entry point.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Package } from './package.js'
import { checkPackage, fixPackage } from './check.js'
import { docxEdit, docxFields, docxRead } from './docx.js'
import { pptxClean, pptxInventory, pptxLayout, pptxSlides } from './pptx.js'
import { xlsxInventory, xlsxRead } from './xlsx.js'
import { contactSheet, decodePng, encodePng } from './png.js'

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg.startsWith('--')) {
      const name = arg.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('-')) { flags[name] = next; index += 1 }
      else flags[name] = true
    } else if (arg.startsWith('-') && arg.length === 2) {
      flags[arg.slice(1)] = argv[index + 1]
      index += 1
    } else positional.push(arg)
  }
  return { positional, flags }
}

const isDir = (path) => existsSync(path) && statSync(path).isDirectory()

export function run(argv) {
  const { positional, flags } = parseArgs(argv)
  const [command, sub, ...rest] = positional
  const pkgOf = (path) => (isDir(path) ? Package.loadDir(path) : Package.open(path))
  if (command === 'unpack') {
    const dest = rest[0]
    Package.open(sub).unpack(dest)
    return { ok: true, data: { dir: resolve(dest) } }
  }
  if (command === 'pack') {
    const pkg = Package.loadDir(sub)
    const findings = flags.against ? checkPackage(pkg, Package.open(flags.against)) : null
    const dest = flags.o ?? rest[0]
    writeFileSync(dest, pkg.save())
    const out = { ok: true, data: { file: resolve(dest), findings } }
    return findings && findings.length ? { ...out, code: 1 } : out
  }
  if (command === 'check') {
    const pkg = pkgOf(sub)
    let findings = checkPackage(pkg, flags.against ? Package.open(flags.against) : undefined)
    if (flags.fix) findings = fixPackage(pkg).remaining
    const out = flags.o ?? (flags['in-place'] ? sub : null)
    if (out) {
      if (isDir(out)) pkg.unpack(out)
      else writeFileSync(out, pkg.save())
    }
    return findings.length ? { ok: true, data: { findings }, code: 1 } : { ok: true, data: { findings } }
  }
  if (command === 'docx' && sub === 'edit') {
    const pkg = Package.open(rest[0])
    const result = docxEdit(pkg, JSON.parse(flags.ops)) ?? {}
    writeFileSync(flags.o, pkg.save())
    return { ok: true, data: { file: resolve(flags.o), changed: result.changed ?? result } }
  }
  if (command === 'docx' && sub === 'fields') return { ok: true, data: docxFields(Package.open(rest[0])) }
  if (command === 'docx' && sub === 'read') {
    const pkg = Package.open(rest[0])
    return { ok: true, data: docxRead(pkg, { changes: Boolean(flags.changes) }) }
  }
  if (command === 'pptx' && sub === 'inventory') return { ok: true, data: pptxInventory(Package.open(rest[0])) }
  if (command === 'pptx' && sub === 'layout') {
    const pkg = Package.open(rest[0])
    const data = pptxLayout(pkg, { autofit: Boolean(flags.autofit) })
    if (flags.o) writeFileSync(flags.o, pkg.save())
    return data.findings.length ? { ok: true, data, code: 1 } : { ok: true, data }
  }
  if (command === 'pptx' && sub === 'clean') {
    const pkg = Package.open(rest[0])
    const data = pptxClean(pkg, { dryRun: Boolean(flags['dry-run']) })
    if (flags.o && !flags['dry-run']) writeFileSync(flags.o, pkg.save())
    return { ok: true, data: flags.o && !flags['dry-run'] ? { ...data, file: resolve(flags.o) } : data }
  }
  if (command === 'pptx' && sub === 'slides') {
    const pkg = Package.open(rest[0])
    const order = String(flags.order).split(',').map((item) => Number(item.trim()))
    const data = pptxSlides(pkg, order)
    writeFileSync(flags.o, pkg.save())
    return { ok: true, data }
  }
  if (command === 'xlsx' && sub === 'inventory') return { ok: true, data: xlsxInventory(Package.open(rest[0])) }
  if (command === 'xlsx' && sub === 'read') return { ok: true, data: xlsxRead(Package.open(rest[0]), flags.sheet) }
  if (command === 'sheet') {
    const files = readdirSync(sub).filter((name) => name.toLowerCase().endsWith('.png')).sort()
    const images = files.map((name) => decodePng(readFileSync(join(sub, name))))
    const sheet = contactSheet(images, { cols: Number(flags.cols ?? 3), width: Number(flags.width ?? 240) })
    writeFileSync(flags.o, encodePng(sheet))
    return { ok: true, data: { file: resolve(flags.o), width: sheet.width, height: sheet.height, images: images.length } }
  }
  throw new Error(`unknown command: ${positional.join(' ')}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = run(process.argv.slice(2))
    process.stdout.write(`${JSON.stringify({ ok: result.ok, data: result.data })}\n`)
    process.exitCode = result.code ?? 0
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: { message: error.message, code: error.code } })}\n`)
    process.exitCode = 1
  }
}
