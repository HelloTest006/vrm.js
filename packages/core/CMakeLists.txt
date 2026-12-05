cmake_minimum_required(VERSION 3.24)
project(vrmjs_core LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(VRMJS_BUILD_TESTS "Build the native unit tests" OFF)

set(VRMJS_CORE_SOURCES
  cpp/src/api.cpp
  cpp/src/world.cpp
  cpp/src/springs.cpp
  cpp/src/rig.cpp
)

set(VRMJS_COMMON_FLAGS -Wall -Wextra -fno-exceptions -fno-rtti)

if(EMSCRIPTEN)
  # A standalone .wasm with no JS glue: the host instantiates it directly and
  # talks to it through the C ABI in cpp/include/vrmjs/core.h.
  add_executable(vrmjs_core ${VRMJS_CORE_SOURCES})
  set_target_properties(vrmjs_core PROPERTIES SUFFIX ".wasm")
  target_include_directories(vrmjs_core PRIVATE cpp/include cpp/src)
  target_compile_options(vrmjs_core PRIVATE ${VRMJS_COMMON_FLAGS} -O3 -msimd128 -flto)
  option(VRMJS_PROFILING "Keep function names in the .wasm for CPU profiles" OFF)
  if(VRMJS_PROFILING)
    # Binaryen's inliner ignores noinline: link at -O1 (no Binaryen
    # inlining) but keep LLVM's link-time optimization at -O3.
    set(VRMJS_LINK_OPT -O1 -Wl,--lto-O3)
  else()
    set(VRMJS_LINK_OPT -O3)
  endif()
  target_link_options(vrmjs_core PRIVATE
    ${VRMJS_LINK_OPT} -flto
    --no-entry
    -sSTANDALONE_WASM=1
    -sALLOW_MEMORY_GROWTH=1
    -sINITIAL_MEMORY=2097152
    -sMALLOC=emmalloc
  )
  option(VRMJS_SCALAR_MATH "Use the scalar math instead of the SIMD kernels (for comparison)" OFF)
  if(VRMJS_SCALAR_MATH)
    target_compile_definitions(vrmjs_core PRIVATE VRMJS_SCALAR_MATH)
  endif()
  if(VRMJS_PROFILING)
    # The per-frame stages stay out of line (VRMJS_STAGE in world.cpp), so
    # profiles attribute time to them; all else is inlined as in release.
    target_compile_definitions(vrmjs_core PRIVATE VRMJS_PROFILING)
    target_link_options(vrmjs_core PRIVATE --profiling-funcs)
  endif()
else()
  add_library(vrmjs_core STATIC ${VRMJS_CORE_SOURCES})
  target_include_directories(vrmjs_core PUBLIC cpp/include cpp/src)
  target_compile_options(vrmjs_core PRIVATE ${VRMJS_COMMON_FLAGS})

  if(VRMJS_BUILD_TESTS)
    enable_testing()
    add_executable(test_world cpp/tests/test_world.cpp)
    target_link_libraries(test_world PRIVATE vrmjs_core)
    target_compile_options(test_world PRIVATE ${VRMJS_COMMON_FLAGS})
    add_test(NAME test_world COMMAND test_world)
  endif()
endif()
