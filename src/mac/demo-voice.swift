// Local, fixed Mandarin fixture. No command-line text, audio input or file I/O.
// Return mono 16 kHz signed PCM16 on stdout. Node adds the RIFF header.
import AVFoundation
import Foundation

guard let speaker = AVSpeechSynthesisVoice(language: "zh-CN") else { exit(1) }
let utterance = AVSpeechUtterance(string: "嗨，你也在看晚霞吗？要不要一起等星星出来？")
utterance.voice = speaker
utterance.rate = AVSpeechUtteranceDefaultSpeechRate
let synth = AVSpeechSynthesizer()
var frames = [Float]()
var inputRate = 0.0
synth.write(utterance) { raw in
    guard let buffer = raw as? AVAudioPCMBuffer else { exit(2) }
    if buffer.frameLength > 0 {
        guard buffer.format.channelCount == 1, let samples = buffer.floatChannelData,
              buffer.format.sampleRate >= 8000,
              inputRate == 0 || inputRate == buffer.format.sampleRate else { exit(3) }
        inputRate = buffer.format.sampleRate
        frames.append(contentsOf: UnsafeBufferPointer(start: samples[0], count: Int(buffer.frameLength)))
        if Double(frames.count) > inputRate * 10 { exit(4) }
        return
    }
    guard !frames.isEmpty, inputRate > 0 else { exit(5) }
    let count = Int(Double(frames.count) * 16000 / inputRate)
    var pcm = Data(capacity: 2 * count)
    for i in 0..<count {
        let position = Double(i) * inputRate / 16000
        let a = Int(position), b = min(a + 1, frames.count - 1)
        let value = frames[a] + (frames[b] - frames[a]) * Float(position - Double(a))
        var sample = Int16(max(-1, min(1, value)) * 32767).littleEndian
        withUnsafeBytes(of: &sample) { pcm.append(contentsOf: $0) }
    }
    FileHandle.standardOutput.write(pcm)
    exit(0)
}
RunLoop.main.run(until: Date().addingTimeInterval(8))
exit(6)
