// macOS helper launched only after a native confirmation. Audio is never written to disk.
import Foundation
import AVFoundation
import Speech
import ScreenCaptureKit

let dictationMode = ProcessInfo.processInfo.environment["CREWLINK_DICTATION"] == "1"
let pcmMode = CommandLine.arguments.contains("--pcm")
let outputLock = NSLock()
let epoch = ProcessInfo.processInfo.systemUptime
func elapsed() -> Int { Int((ProcessInfo.processInfo.systemUptime - epoch) * 1000) }
func emit(_ source: String, _ state: String, _ text: String = "", at: Int? = nil) {
    let row: [String:Any] = ["source":source,"state":state,"text":state == "pcm" ? text : String(text.prefix(1500)),"at":at ?? elapsed()]
    if var data = try? JSONSerialization.data(withJSONObject: row) {
        data.append(10)
        outputLock.lock(); defer {outputLock.unlock()}
        FileHandle.standardOutput.write(data)
    }
}

// Each lane has its own local speech recognizer and clock. A new segment starts
// after a pause, so callbacks cannot overwrite previous finalized captions.
final class Lane {
    let source: String
    let recognizer: SFSpeechRecognizer?
    var converter: AVAudioConverter?
    var pcmOrigin: Int?
    var pcmFloor = 0
    var pcmFrames = 0
    var pcmClosed = false
    var lastLevel = 0
    var transcription: SFTranscription?
    let mono = AVAudioFormat(standardFormatWithSampleRate:16000, channels:1)!
    let lock = NSLock()
    var request: SFSpeechAudioBufferRecognitionRequest?
    var task: SFSpeechRecognitionTask?
    var generation = 0
    var phrase = ""
    var start = 0
    var offset = 0
    var lastUpdate = 0
    var stopped = false

    init?(_ name: String) {
        source = name
        if pcmMode { recognizer = nil; return }
        guard let r = SFSpeechRecognizer(locale: Locale(identifier:"zh-CN")), r.supportsOnDeviceRecognition else {
            emit(name,"unavailable"); return nil
        }
        recognizer = r
    }
    func push(_ buffer:AVAudioPCMBuffer) {
        lock.lock(); defer {lock.unlock()}
        if dictationMode, source == "local", elapsed() - lastLevel >= 80, let samples = buffer.floatChannelData?[0] {
            lastLevel = elapsed()
            var peak: Float = 0
            for i in 0..<Int(buffer.frameLength) { peak = max(peak, abs(samples[i])) }
            emit(source, "level", String(min(1, peak * 5)))
        }
        guard pcmMode else {request?.append(buffer); return}
        guard !pcmClosed else {return}
        guard buffer.frameLength > 0 else {return}
        // Average all float channels, including interleaved ScreenCaptureKit audio.
        let input: AVAudioPCMBuffer
        let channels = Int(buffer.format.channelCount)
        if channels > 1, let data = buffer.floatChannelData {
            guard let format = AVAudioFormat(standardFormatWithSampleRate:buffer.format.sampleRate, channels:1),
                  let mixed = AVAudioPCMBuffer(pcmFormat:format, frameCapacity:buffer.frameLength),
                  let output = mixed.floatChannelData?[0] else {return}
            mixed.frameLength = buffer.frameLength
            let interleaved = buffer.format.isInterleaved
            for i in 0..<Int(buffer.frameLength) {
                var sum: Float = 0
                for c in 0..<channels {sum += interleaved ? data[0][i * channels + c] : data[c][i]}
                output[i] = sum / Float(channels)
            }
            input = mixed
        } else {input = buffer}
        if converter?.inputFormat != input.format {
            convert(nil)
            converter = AVAudioConverter(from:input.format, to:mono)
            converter?.primeMethod = .none
            converter?.downmix = input.format.channelCount > 1
        }
        convert(input)
    }
    // Keep the filter alive across callbacks. Only signal EOF on format change or stop.
    func convert(_ input: AVAudioPCMBuffer?) {
        guard let converter = converter else {return}
        let frames = Double(input?.frameLength ?? 0)
        let capacity = max(2048, AVAudioFrameCount(ceil(frames * 16000 / converter.inputFormat.sampleRate)) + 64)
        guard let out = AVAudioPCMBuffer(pcmFormat:mono, frameCapacity:capacity) else {return}
        var sent = false
        var error: NSError?
        while true {
            out.frameLength = 0
            let status = converter.convert(to:out, error:&error) { _, state in
                guard let input = input else {state.pointee = .endOfStream; return nil}
                if sent {state.pointee = .noDataNow; return nil}
                sent = true; state.pointee = .haveData; return input
            }
            guard status != .error, out.frameLength > 0 else {return}
            sendPCM(out)
            if status != .haveData {return}
        }
    }
    func sendPCM(_ out: AVAudioPCMBuffer) {
        guard let samples = out.floatChannelData?[0] else {return}
        let count = Int(out.frameLength)
        if pcmOrigin == nil {pcmOrigin = max(pcmFloor, elapsed() - count/16)}
        for i in stride(from:0, to:count, by:1600) {
            let data = Data(bytes:samples.advanced(by:i), count:min(1600,count-i)*4)
            emit(source,"pcm",data.base64EncodedString(),at:(pcmOrigin ?? 0) + (pcmFrames + i)/16)
        }
        pcmFrames += count
    }
    func push(_ buffer:CMSampleBuffer) {
        if pcmMode {
            guard let description = buffer.formatDescription else {return}
            let format = AVAudioFormat(cmAudioFormatDescription:description)
            guard let pcm = AVAudioPCMBuffer(pcmFormat:format,frameCapacity:AVAudioFrameCount(buffer.numSamples)) else {return}
            pcm.frameLength = pcm.frameCapacity
            if CMSampleBufferCopyPCMDataIntoAudioBufferList(buffer, at:0, frameCount:Int32(buffer.numSamples),
                    into:pcm.mutableAudioBufferList) == noErr {push(pcm)}
            return
        }
        lock.lock(); defer {lock.unlock()}
        request?.appendAudioSampleBuffer(buffer)
    }
    func begin() {
        guard !stopped, let recognizer = recognizer else {return}
        generation += 1
        let ticket = generation
        let next = SFSpeechAudioBufferRecognitionRequest()
        next.requiresOnDeviceRecognition = true
        next.shouldReportPartialResults = true
        next.addsPunctuation = true
        phrase = ""
        start = elapsed()
        offset = 0
        lock.lock(); request = next; lock.unlock()
        task = recognizer.recognitionTask(with: next) { [weak self] result,error in
            let errorCode = (error as NSError?)?.code
            DispatchQueue.main.async {
                guard let self=self, self.generation==ticket, !self.stopped else {return}
                if let speech=result?.bestTranscription, !speech.formattedString.isEmpty {
                    self.transcription = speech
                    self.phrase = speech.formattedString
                    self.lastUpdate = elapsed()
                    self.offset = Int((speech.segments.first?.timestamp ?? 0) * 1000)
                    emit(self.source,"partial",self.phrase,at:self.start+self.offset)
                }
                if result?.isFinal == true {self.finish(true)}
                else if let code = errorCode {
                    if code == 1110 && elapsed() - self.start > 1000 { self.finish(true) }
                    else { self.stop(); emit(self.source,"unavailable") }
                }
            }
        }
    }
    func tick() {
        if stopped || task == nil { return }
        if elapsed()-start >= 45000 || (!phrase.isEmpty && elapsed()-lastUpdate > 1800) {finish(true)}
    }
    func finish(_ restart:Bool) {
        generation += 1
        lock.lock();let old = request; request=nil;lock.unlock()
        old?.endAudio()
        task?.cancel();task=nil
        // Split on measured word gaps without inventing a new identity for each pause.
        if let speech = transcription, let first = speech.segments.first {
            let text = phrase as NSString
            var index = 0, time = first.timestamp, previous = first
            for segment in speech.segments.dropFirst() {
                let split = segment.substringRange.location
                if segment.timestamp - previous.timestamp - previous.duration >= 0.65 && split > index && split < text.length {
                    emit(source,"caption",text.substring(with:NSRange(location:index,length:split-index)),at:start+Int(time*1000))
                    index = split; time = segment.timestamp
                }
                previous = segment
            }
            emit(source,"caption",text.substring(from:index),at:start+Int(time*1000))
        } else if !phrase.isEmpty {emit(source,"caption",phrase,at:start+offset)}
        phrase=""; transcription=nil
        if restart {begin()}
    }
    // Finish only the interrupted segment. Keep the meeting epoch and the
    // decoder alive. The first replacement packet includes elapsed downtime.
    func interrupted() {
        if !pcmMode { finish(false); return }
        lock.lock(); defer {lock.unlock()}
        convert(nil)
        converter = nil
        if let origin = pcmOrigin {
            pcmFloor = origin + pcmFrames/16
            pcmOrigin = nil
            pcmFrames = 0
        }
    }
    func stop() {
        stopped=true
        if pcmMode {
            lock.lock(); defer {lock.unlock()}
            guard !pcmClosed else {return}
            pcmClosed = true
            convert(nil)
        } else {finish(false)}
    }
}

// Snapshot while ScreenCaptureKit still owns the callback's Error. Only
// classified diagnostics cross the helper protocol, never OS text or paths.
struct CaptureFailure: Sendable {
    let domain: String
    let code: Int
    let description: String
    init(_ error: Error) {
        let value = error as NSError
        domain = value.domain
        code = value.code
        description = value.localizedDescription
    }
    var denied: Bool { domain == SCStreamErrorDomain && code == SCStreamError.Code.userDeclined.rawValue }
    var category: String {
        if domain == "meeting" { return "display" }
        if domain == SCStreamErrorDomain { return "screen" }
        let text = description.lowercased()
        if text.contains("timed out") || text.contains("超时") { return "timeout" }
        if text.contains("audio") || text.contains("音频") { return "audio" }
        return "capture"
    }
}

final class Remote: NSObject, SCStreamOutput, SCStreamDelegate {
    let lane: Lane
    let samples = DispatchQueue(label:"meeting.remote")
    private(set) var stream: SCStream?
    private var firstPacket = false
    @MainActor private var attempts = 0
    init(_ lane:Lane) {self.lane=lane}
    @MainActor func reportFailure(_ failure: CaptureFailure) {
        guard !lane.stopped else { return }
        lane.stop()
        let detail = "\(failure.category):\(failure.code):\(attempts)"
        emit("remote", failure.denied ? "denied" : "unavailable", detail)
        FileHandle.standardError.write(Data("crewlink-capture \(detail)\n".utf8))
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard self.stream === stream, type == .audio, sampleBuffer.isValid else { return }
        lane.push(sampleBuffer)
        if firstPacket {
            firstPacket = false
            DispatchQueue.main.async { [weak self,weak stream] in
                guard let stream=stream, self?.stream === stream else { return }
                self?.attempts = 0
            }
        }
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let failure = CaptureFailure(error)
        DispatchQueue.main.async { [weak self,weak stream] in
            guard let self=self, let stream=stream, self.stream === stream, !self.lane.stopped else { return }
            // Drain packets already queued for this stream and discard all late ones.
            self.samples.sync { self.stream = nil }
            self.lane.interrupted()
            Task { @MainActor in
                await self.recover(failure, restart:self.start)
            }
        }
    }
    @MainActor func recover(_ initial: CaptureFailure, restart: @MainActor () async throws -> Void) async {
        var failure = initial
        while !lane.stopped && !Task.isCancelled {
            guard !failure.denied, attempts < 3 else { reportFailure(failure); return }
            let delay = UInt64(250_000_000) << attempts
            attempts += 1
            emit("remote", "reconnecting", String(attempts))
            do { try await Task.sleep(nanoseconds:delay) } catch { return }
            guard !lane.stopped && !Task.isCancelled else { return }
            do { try await restart(); return }
            catch { failure = CaptureFailure(error) }
        }
    }
    @MainActor func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(true,onScreenWindowsOnly:true)
        guard !lane.stopped && !Task.isCancelled else { return }
        guard let display=content.displays.first else { throw NSError(domain:"meeting",code:1) }
        let filter=SCContentFilter(display:display,excludingWindows:[])
        let config=SCStreamConfiguration()
        config.width=2;config.height=2
        config.minimumFrameInterval=CMTime(value:1,timescale:1)
        config.capturesAudio=true
        config.sampleRate=16000;config.channelCount=1
        config.excludesCurrentProcessAudio=true
        let capture=SCStream(filter:filter,configuration:config,delegate:self)
        // No video output is attached.
        try capture.addStreamOutput(self,type:.audio,sampleHandlerQueue:samples)
        samples.sync { stream=capture; firstPacket=true }
        do { try await capture.startCapture() }
        catch {
            guard stream === capture else { return } // didStop already owns recovery.
            samples.sync { stream=nil }
            throw error
        }
        guard stream === capture, !lane.stopped, !Task.isCancelled else {
            samples.sync { if self.stream === capture { self.stream = nil } }
            try? await capture.stopCapture()
            return
        }
        lane.begin();emit("remote","listening")
    }
}
@main @MainActor struct Capture {
    static let mic = AVAudioEngine()
    static var lanes: [Lane] = []

    static func main() async {
        let args=Set(CommandLine.arguments.dropFirst()).subtracting(["--pcm"])
        let sources=args.intersection(["local","remote"])
        guard !sources.isEmpty && sources==args && (!dictationMode || sources == ["local"]) else { exit(2) }
        var remote:Remote?
        let input=FileHandle.standardInput
        input.readabilityHandler = { channel in
            let bytes=channel.availableData
            if bytes.isEmpty || bytes.contains(10) {
                channel.readabilityHandler=nil
                DispatchQueue.main.async {
                    if mic.isRunning {mic.stop()}
                    for lane in lanes {lane.stop()}
                    exit(0)
                }
            }
        }
        let granted:Bool = pcmMode ? true : await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { state in continuation.resume(returning:state == .authorized) }
        }
        guard granted else {for source in sources {emit(source,"speech-denied")};return}
        // Keep segmenting the first lane while the second permission prompt is open.
        let ticker = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds:250_000_000)
                for lane in lanes {lane.tick()}
                if mic.isRunning && lanes.contains(where: {$0.source=="local" && $0.stopped}) {mic.stop()}
            }
        }
        defer { ticker.cancel() }
        if sources.contains("local"), let lane=Lane("local") {
            if await AVCaptureDevice.requestAccess(for:.audio) {
                let node=mic.inputNode
                let format=node.outputFormat(forBus:0)
                if format.sampleRate > 0 && format.channelCount > 0 {
                    node.installTap(onBus:0,bufferSize:1024,format:format) {buffer,_ in lane.push(buffer)}
                    do {
                        try mic.start()
                        lane.begin(); lanes.append(lane); emit("local","listening")
                    } catch { emit("local","unavailable") }
                } else {emit("local","unavailable")}
            } else {emit("local","denied")}
        }
        if sources.contains("remote"), let lane=Lane("remote") {
            let output=Remote(lane)
            do { try await output.start();remote=output;lanes.append(lane) }
            catch {output.reportFailure(CaptureFailure(error))}
        }
        while lanes.contains(where: { !$0.stopped }) {
            try? await Task.sleep(nanoseconds:250_000_000)
            if let r=remote, r.lane.stopped {try? await r.stream?.stopCapture(); remote=nil}
        }
        mic.stop()
        if let r=remote {try? await r.stream?.stopCapture()}
    }
}
