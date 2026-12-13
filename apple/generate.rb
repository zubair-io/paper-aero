require "xcodeproj"
p = Xcodeproj::Project.new("PaperAero.xcodeproj")
group=p.main_group.new_group("Sources","Sources")
files=Dir["Sources/*.swift"].sort.map{|f|group.new_file(File.basename(f))}
[[:osx,"Mac","14.0"],[:ios,"iOS","17.0"]].each do |platform,label,version|
 name="Paper Aero #{label}"
 t=p.new_target(:application,name,platform,version)
 t.add_file_references(files)
 phase=t.new_shell_script_build_phase("Bundle Angular and native runtime")
 phase.shell_script='bash "$SRCROOT/build.sh"'
 phase.always_out_of_date="1"
 t.build_configurations.each do |c|
 s=c.build_settings
 s.merge!({"PRODUCT_BUNDLE_IDENTIFIER"=>"aero.paper.app","PRODUCT_NAME"=>"Paper Aero","SWIFT_VERSION"=>"5.0","GENERATE_INFOPLIST_FILE"=>"YES","ENABLE_USER_SCRIPT_SANDBOXING"=>"NO","CODE_SIGN_STYLE"=>"Automatic","MARKETING_VERSION"=>"0.1","CURRENT_PROJECT_VERSION"=>"1","INFOPLIST_KEY_NSLocalNetworkUsageDescription"=>"Connect Paper Aero to one phone on your local network when you choose to share a project."})
 if platform==:ios
 s.merge!({"TARGETED_DEVICE_FAMILY"=>"1,2","INFOPLIST_KEY_UILaunchScreen_Generation"=>"YES","INFOPLIST_KEY_UIApplicationSceneManifest_Generation"=>"YES"})
 else
 s["ARCHS"]="arm64"
 end
 end
 scheme=Xcodeproj::XCScheme.new
 scheme.configure_with_targets(t,t)
 scheme.save_as(p.path,name,true)
end
p.save
